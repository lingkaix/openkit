import type { CredentialHolders, OperationOutput } from '@openkit/app-api-schemas';
import { VaultFieldTypeSchema } from '@openkit/app-api-schemas';
import type { QueryClient } from '@tanstack/react-query';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import { currentList, useSentChanges } from '../../app/sent-change';
import {
  Button,
  Card,
  Dialog,
  DialogFooter,
  InlineAlert,
  Modal,
  Picker,
  Switch,
  TextField,
} from '../../primitives';
import { workspaceOfferText } from '../account/workspace-offer-label';
import { workspaceBelongsToCaller } from '../chat/data';
import { useWorkspaceSummaries } from './data';
import { redactSecretShapedText } from './secret-safe';
import { compareFields, useRecipient } from './setting-forms';
import {
  BACKUP_COPY_NOTICE,
  formatHolderList,
  NOT_ERASED_NOTICE,
  SHOWN_TO_PERSON_NOTICE,
} from './VaultWithdrawalDialog';

type Item = OperationOutput<'vault.user-reference-list'>['items'][number];
type Share = OperationOutput<'vault.share-list'>['items'][number];
type Action =
  | { kind: 'add' }
  | { kind: 'share' | 'edit' | 'replace' | 'holders'; item: Item }
  | { kind: 'take back'; share: Share; label: string };

function holders(list: CredentialHolders) {
  return [
    formatHolderList(list) || (list.complete ? 'None.' : 'No confirmed holders.'),
    list.complete ? '' : 'The list is incomplete.',
  ].join(' ');
}

/** Mount the response only for this confirmed act. The query client never receives a field value. */
export function ShowValue({
  referenceId,
  workspaceId,
  disabled,
}: {
  referenceId: string;
  workspaceId?: string;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const changes = useSentChanges(useCoreClient());
  return (
    <>
      <Button size="sm" variant="secondary" isDisabled={disabled} onPress={() => setOpen(true)}>
        Show value
      </Button>
      {workspaceId ? (
        <EarlierChanges
          changes={changes}
          home={(s) => s.home === revealHome(workspaceId) && s.reference === referenceId}
        />
      ) : null}
      {open ? (
        <ShowDialog
          referenceId={referenceId}
          workspaceId={workspaceId}
          close={() => setOpen(false)}
        />
      ) : null}
    </>
  );
}

function ShowDialog({
  referenceId,
  workspaceId,
  close,
}: {
  referenceId: string;
  workspaceId?: string;
  close: () => void;
}) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const item = { workspaceId, referenceId };
  const form = workspaceId
    ? changes.forms.bind(revealWorkspace, item, { values: {}, revision: null }, cache)
    : changes.forms.bind(revealPersonal, item, { values: {}, revision: null }, cache);
  const receive = useRecipient(form.key);
  const { state } = form;
  const busy = !form.send;
  function show() {
    void form.send?.(undefined, { signal: receive(), confirmed: setResult });
  }
  const [result, setResult] = useState<OperationOutput<'vault.user-secret-reveal'> | null>(null);
  return (
    <Modal
      isOpen
      onOpenChange={(next) => {
        if (!next) close();
      }}
    >
      <Dialog title="Show value">
        <p>
          Once shown, the value cannot be taken back. Make sure nobody else can see your screen.
        </p>
        <ChangeStatus changes={changes} state={state} />
        {result?.fields.map((field) => (
          <div key={field.id}>
            <strong>{field.id}</strong>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all">
              {'value' in field ? field.value : field.base64}
            </pre>
          </div>
        ))}
        <DialogFooter>
          <Button onPress={close}>Close</Button>
          {!result ? (
            <Button variant="accent" isDisabled={busy} onPress={show}>
              Show once
            </Button>
          ) : null}
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

/** Personal inventory stays available without a selected Workspace. */
export function PersonalVault({ workspaceId }: { workspaceId: string | null }) {
  const client = useCoreClient();
  const { failed } = useConnection();
  const changes = useSentChanges(useCoreClient());
  const [action, setAction] = useState<Action | null>(null);
  const [message, setMessage] = useState('');
  const inventory = useQuery({
    queryKey: ['settings', 'personal-vault'],
    queryFn: async () => {
      const [items, shares, history] = await Promise.all([
        client.operations['vault.user-reference-list']({}),
        client.operations['vault.share-list']({}),
        client.operations['vault.user-use-list']({}),
      ]);
      return { items: items.items, shares: shares.items, history: history.vaultUseRecords };
    },
  });
  return (
    <section className="flex flex-col gap-3" aria-label="My secrets">
      <div className="flex items-center justify-between">
        <h2 className="font-bold">My secrets</h2>
        <Button variant="accent" isDisabled={failed} onPress={() => setAction({ kind: 'add' })}>
          Add secret
        </Button>
      </div>
      {workspaceId ? <EarlierChanges changes={changes} home={revealHome(workspaceId)} /> : null}
      {changes.unshown('personal-vault').map((change) => (
        <ChangeStatus
          key={change.id}
          fallback
          changes={changes}
          state={change}
          current={change.looked ? <p>{currentList}</p> : null}
        />
      ))}
      {message ? <p role="status">{message}</p> : null}
      {inventory.isError ? (
        <InlineAlert
          message="Couldn't load personal Vault records."
          onRetry={() => void inventory.refetch()}
        />
      ) : null}
      {inventory.data?.items.length === 0 ? <p>No personal secrets yet.</p> : null}
      {inventory.data?.items.map((item) => (
        <Card key={item.referenceId}>
          <p className="font-bold">
            {item.displayName ?? item.referenceId} · {item.status}
          </p>
          <div className="flex flex-wrap gap-2">
            {item.status === 'active' && item.peopleMaySee ? (
              <ShowValue disabled={failed} referenceId={item.referenceId} />
            ) : null}
            {item.status !== 'revoked' ? (
              <>
                <Button
                  size="sm"
                  isDisabled={failed}
                  onPress={() => setAction({ kind: 'replace', item })}
                >
                  Replace
                </Button>
                <Button
                  size="sm"
                  isDisabled={failed}
                  onPress={() => setAction({ kind: 'edit', item })}
                >
                  Edit
                </Button>
                <Button
                  size="sm"
                  isDisabled={failed || item.status !== 'active'}
                  onPress={() => setAction({ kind: 'share', item })}
                >
                  Share
                </Button>
              </>
            ) : null}
            <Button
              size="sm"
              isDisabled={failed}
              onPress={() => setAction({ kind: 'holders', item })}
            >
              Who may still have it
            </Button>
          </div>
        </Card>
      ))}
      <h3 className="font-bold">Shares</h3>
      {inventory.data?.shares.map((share) => (
        <div key={share.shareId}>
          <p>
            {inventory.data.items.find((item) => item.referenceId === share.referenceId)
              ?.displayName ?? share.referenceId}{' '}
            ·{' '}
            {share.status === 'workspace-deleted'
              ? 'Workspace deleted'
              : `${share.workspaceId} · ${share.status}`}{' '}
            · {share.audience === 'own-work' ? 'My work' : 'All members'} ·{' '}
            {share.workersMayHold ? 'Workers may hold it' : 'No Worker may hold it'}
            {share.expiresAt ? ` · Expires ${new Date(share.expiresAt).toLocaleString()}` : ''}
          </p>
          {!share.endedAt ? (
            <Button
              size="sm"
              isDisabled={failed}
              onPress={() =>
                setAction({
                  kind: 'take back',
                  share,
                  label:
                    inventory.data?.items.find((item) => item.referenceId === share.referenceId)
                      ?.displayName ?? share.referenceId,
                })
              }
            >
              Take back
            </Button>
          ) : null}
        </div>
      ))}
      <details>
        <summary>My use history</summary>
        {inventory.data?.history.map((use) => (
          <p key={use.useId}>
            {use.vaultReferenceId} · {use.resolvingPath} · {use.outcome} ·{' '}
            {new Date(use.usedAt).toLocaleString()}
          </p>
        ))}
      </details>
      {action ? (
        <PersonalDialog
          action={
            'item' in action
              ? {
                  ...action,
                  item:
                    inventory.data?.items.find((i) => i.referenceId === action.item.referenceId) ??
                    action.item,
                }
              : action
          }
          workspaceId={workspaceId}
          close={() => setAction(null)}
          done={(status) => {
            setMessage(status);
            setAction(null);
          }}
        />
      ) : null}
    </section>
  );
}

const titles = {
  add: 'Add secret',
  replace: 'Replace value',
  edit: 'Edit secret',
  share: 'Share with a Workspace',
  holders: 'Who may still have it',
  'take back': 'Take back share',
};

function PersonalDialog({
  action,
  workspaceId,
  close,
  done,
}: {
  action: Action;
  workspaceId: string | null;
  close: () => void;
  done: (message: string) => void;
}) {
  const client = useCoreClient();
  const options =
    useWorkspaceSummaries()
      .data?.filter(workspaceBelongsToCaller)
      .map(({ workspace }) => ({
        id: workspace.id,
        label: workspaceOfferText(workspace.name, workspace.id),
      })) ?? [];
  const item = 'item' in action ? action.item : undefined;
  const referenceId = item?.referenceId ?? '';
  const { kind } = action;
  const [values, setValues] = useState<Record<string, string>>({});
  const [emergency, setEmergency] = useState(false);
  const preview = useQuery({
    queryKey: ['settings', 'personal-vault', 'holders', referenceId],
    enabled: kind === 'holders',
    queryFn: () => client.operations['vault.user-withdrawal-preview']({ referenceId }),
  });
  const fields = item?.fields ?? [{ id: 'value', type: 'concealed' as const }];
  const cache = useQueryClient();
  const entering = kind === 'add' || kind === 'replace';
  const changes = useSentChanges(useCoreClient());
  const resource = {
    preview: String(preview.dataUpdatedAt),
    referenceId: action.kind === 'take back' ? action.share.referenceId : referenceId,
    shareId: action.kind === 'take back' ? action.share.shareId : '',
    label: redactSecretShapedText(
      action.kind === 'take back'
        ? `${action.label} with ${action.share.workspaceId}`
        : (item?.displayName ?? referenceId)
    ),
  };
  const current = {
    revision: item,
    values: {
      name: item?.displayName ?? '',
      visible: item?.peopleMaySee ?? false,
      hold: kind === 'share' ? false : (item?.workersMayHold ?? false),
      target: options.find((option) => option.id === workspaceId)?.id ?? options[0]?.id,
      all: false,
      expiry: '',
    },
  };
  function bind() {
    switch (kind) {
      case 'add':
        return { kind, form: changes.forms.bind(addPersonal, resource, current, cache) } as const;
      case 'replace':
        return {
          kind,
          form: changes.forms.bind(replacePersonal, resource, current, cache),
        } as const;
      case 'edit':
        return { kind, form: changes.forms.bind(editPersonal, resource, current, cache) } as const;
      case 'share':
        return { kind, form: changes.forms.bind(sharePersonal, resource, current, cache) } as const;
      case 'take back':
        return { kind, form: changes.forms.bind(stopShare, resource, current, cache) } as const;
      case 'holders':
        return {
          kind,
          form: changes.forms.bind(
            emergency ? stopEmergency : stopPersonal,
            resource,
            current,
            cache
          ),
        } as const;
    }
  }
  const bound = bind();
  const { form } = bound;
  const receive = useRecipient(form.key);
  const { name, visible, hold, target, all, expiry } = form.values;
  const { state } = form;
  const busy = state?.phase === 'sending';
  const failed = form.locked;
  function cancel() {
    if (!failed) form.discard();
    close();
  }
  function apply() {
    if (!form.send) return;
    const direct = { signal: receive(), confirmed: () => done('Saved.') };
    setValues({});
    switch (bound.kind) {
      case 'add':
        void bound.form.send?.(values.value, direct);
        break;
      case 'replace':
        void bound.form.send?.(
          fields.map(({ id, type }) =>
            type === 'file'
              ? { id, type, base64: values[id]! }
              : { id, type: VaultFieldTypeSchema.exclude(['file']).parse(type), value: values[id]! }
          ),
          direct
        );
        break;
      case 'edit':
      case 'share':
        void bound.form.send?.(undefined, direct);
        break;
      case 'take back':
        void bound.form.send?.(undefined, {
          ...direct,
          confirmed: (result) =>
            done(`Share ended. Who may still have it — ${holders(result.keptByTurns)}`),
        });
        break;
      case 'holders':
        void bound.form.send?.(undefined, {
          ...direct,
          confirmed: (result) => {
            const remaining = 'stillMayHave' in result ? result.stillMayHave : result.keptByTurns;
            done(
              [
                'Withdrawn.',
                result.storedValueErased ? '' : NOT_ERASED_NOTICE,
                'stoppedTurns' in result ? `Stopped — ${holders(result.stoppedTurns)}` : '',
                `Workers and programs that may still have it — ${holders(remaining)}`,
                remaining.shownToPerson ? SHOWN_TO_PERSON_NOTICE : '',
                BACKUP_COPY_NOTICE,
              ].join(' ')
            );
          },
        });
        break;
    }
  }
  return (
    <Modal
      isOpen
      onOpenChange={(next) => {
        if (!next && !busy) cancel();
      }}
    >
      <Dialog title={titles[kind]} data-held={failed}>
        <BlockedBy change={form.by} />
        <DraftConflictNotice
          form={form}
          label="Review secret"
          {...compareFields(form.written, shared.labels, current.values, form.values)}
        />
        <ChangeStatus changes={changes} state={state} afterLeave={close} />
        {item ? <p>{item.displayName ?? referenceId}</p> : null}
        {kind === 'add' || kind === 'edit' ? (
          <TextField
            isDisabled={failed}
            label="Name"
            value={name}
            onChange={(name) => form.edit({ name })}
          />
        ) : null}
        {entering
          ? fields.map(({ id, type }) => (
              <TextField
                key={id}
                type="password"
                autoComplete="off"
                label={kind === 'add' ? 'Secret value' : id + (type === 'file' ? ' (base64)' : '')}
                isDisabled={failed}
                value={values[id] ?? ''}
                onChange={(value) => setValues({ ...values, [id]: value })}
              />
            ))
          : null}
        {kind === 'share' ? (
          <>
            <Picker
              label="Workspace"
              items={options}
              isDisabled={failed}
              selectedKey={target ?? null}
              onSelectionChange={(key) => form.edit({ target: String(key) })}
            />
            <Switch isDisabled={failed} isSelected={all} onChange={(all) => form.edit({ all })}>
              Allow work for all members instead of just my work
            </Switch>
            <TextField
              label="Expires at (optional, ISO date and time)"
              isDisabled={failed}
              value={expiry}
              onChange={(expiry) => form.edit({ expiry })}
            />
          </>
        ) : null}
        {kind === 'edit' || entering ? (
          <Switch
            isSelected={visible}
            isDisabled={failed || (kind === 'edit' && !item?.peopleMaySee)}
            onChange={(visible) => form.edit({ visible })}
          >
            Allow showing this value
          </Switch>
        ) : null}
        {kind === 'edit' || entering || kind === 'share' ? (
          <Switch
            isSelected={hold}
            isDisabled={failed || ((kind === 'edit' || kind === 'share') && !item?.workersMayHold)}
            onChange={(hold) => form.edit({ hold })}
          >
            Allow Workers to hold this value
          </Switch>
        ) : null}
        {kind === 'share' ? (
          <p aria-live="polite">
            {all && hold
              ? 'If the Workspace grants access, other members can get this value from their Workers.'
              : 'Sharing permits a Workspace grant. It never shows the value to another person.'}
          </p>
        ) : null}
        {kind === 'holders' ? (
          <>
            {preview.data ? (
              <>
                <p>
                  Workers and programs with the value — {holders(preview.data.workersWithValue)}
                </p>
                {preview.data.workersWithValue.shownToPerson ? (
                  <p>{SHOWN_TO_PERSON_NOTICE}</p>
                ) : null}
                {preview.data.workersUsingThroughOpenKit ? (
                  <p>
                    Workers using it through OpenKit —{' '}
                    {holders(preview.data.workersUsingThroughOpenKit)}
                  </p>
                ) : null}
              </>
            ) : (
              <p>{preview.isError ? 'The list is incomplete.' : 'Checking holders…'}</p>
            )}
            <p>
              Withdrawal ends all shares. Emergency withdrawal also stops Workers that may have this
              value.
            </p>
            <p>{BACKUP_COPY_NOTICE}</p>
          </>
        ) : null}
        {kind === 'take back' ? (
          <p>
            End this share with {action.share.workspaceId}? Running Workers may keep this value.
          </p>
        ) : null}
        <DialogFooter>
          <Button isDisabled={busy} onPress={cancel}>
            Cancel
          </Button>
          {kind === 'holders' ? (
            <>
              {!emergency && item?.status !== 'revoked' ? (
                <Button isDisabled={busy || failed} onPress={() => apply()}>
                  Withdraw
                </Button>
              ) : null}
              <Button
                isDisabled={busy || failed}
                onPress={() => (emergency ? apply() : setEmergency(true))}
              >
                {emergency ? 'Confirm emergency withdrawal' : 'Emergency withdrawal'}
              </Button>
            </>
          ) : (
            <Button
              variant="accent"
              isDisabled={
                busy ||
                !form.send ||
                ((kind === 'add' || kind === 'edit') && !name.trim()) ||
                (entering && fields.some(({ id }) => !values[id])) ||
                (kind === 'share' &&
                  (!target || (!!expiry && !Number.isFinite(Date.parse(expiry)))))
              }
              onPress={() => apply()}
            >
              {kind === 'share'
                ? 'Confirm share'
                : kind === 'take back'
                  ? 'Confirm take back'
                  : 'Save secret'}
            </Button>
          )}
        </DialogFooter>
      </Dialog>
    </Modal>
  );
}

const refreshPersonal = (cache: QueryClient) =>
  Promise.all([cache.invalidateQueries({ queryKey: ['settings', 'vault-workspace-shares'] })]);
type RevealTarget = { workspaceId?: string | undefined; referenceId: string };
const reveal = defineForm<RevealTarget, Record<never, never>, null>();
const revealHome = (workspaceId?: string) =>
  workspaceId ? `workspace-reveal/${workspaceId}` : 'personal-vault';
const revealFields = {
  home: ({ workspaceId }: RevealTarget) => revealHome(workspaceId),
  reference: ({ referenceId }: RevealTarget) => referenceId,
  result: 'none' as const,
  id: 'vault-reveal',

  identity: ({ workspaceId, referenceId }: RevealTarget) => [workspaceId ?? '', referenceId],
  things: ({ workspaceId, referenceId }: RevealTarget) => [
    workspaceId
      ? ['vault', 'workspace', workspaceId, referenceId]
      : ['vault', 'personal', referenceId],
  ],
  labels: {},
  words: 'the value was shown',
  refusal: 'Could not show the value.',
};
const revealWorkspace = reveal({
  ...revealFields,
  operation: 'vault.secret-reveal',
  input: (t) => ({ workspaceId: t.workspaceId!, referenceId: t.referenceId, confirmed: true }),
});
const revealPersonal = reveal({
  ...revealFields,
  operation: 'vault.user-secret-reveal',
  input: (t) => ({ referenceId: t.referenceId, confirmed: true }),
});
type Resource = { referenceId: string; shareId: string; label: string; preview: string };
type PersonalFields = {
  name: string;
  visible: boolean;
  hold: boolean;
  target: string | undefined;
  all: boolean;
  expiry: string;
};
const personal = defineForm<Resource, PersonalFields, Item | undefined>();
const shared = {
  result: ['settings', 'personal-vault'],
  related: refreshPersonal,
  identity: (t: Resource) => [t.referenceId, t.shareId],
  things: (t: Resource) => [['vault', 'personal', t.referenceId]],
  labels: {
    name: 'Name',
    visible: 'Visibility',
    hold: 'Worker access',
    target: 'Workspace',
    all: 'Audience',
    expiry: 'Expiry',
  },
  home: () => 'personal-vault',
};
const addPersonal = personal({
  risk: 'duplicate' as const,
  ...shared,
  id: 'add-personal',
  operation: 'vault.user-secret-create',

  words: 'the secret was saved',
  input: (_, v) => ({
    displayName: v.name,
    secretKind: 'api-key',
    peopleMaySee: v.visible,
    workersMayHold: v.hold,
  }),
});
const replacePersonal = personal({
  risk: 'replace' as const,
  ...shared,
  id: 'replace-personal',
  operation: 'vault.user-secret-rotate',
  words: 'the secret was replaced',
  overwrites: true,
  input: ({ referenceId }, v) => ({ referenceId, peopleMaySee: v.visible, workersMayHold: v.hold }),
});
const editPersonal = personal({
  ...shared,
  id: 'edit-personal',
  operation: 'vault.user-secret-edit',
  words: 'the secret was updated',
  overwrites: true,
  input: ({ referenceId }, v, base) => ({
    referenceId,
    displayName: v.name,
    ...(base.values.visible && !v.visible ? { peopleMaySee: false } : {}),
    ...(base.values.hold && !v.hold ? { workersMayHold: false } : {}),
  }),
});
const sharePersonal = personal({
  risk: 'duplicate' as const,
  ...shared,
  id: 'share-personal',
  operation: 'vault.share-create',
  words: 'the secret was shared',
  input: ({ referenceId }, v) => ({
    referenceId,
    workspaceId: v.target!,
    audience: v.all ? 'workspace' : 'own-work',
    workersMayHold: v.hold,
    ...(v.expiry ? { expiresAt: new Date(v.expiry).toISOString() } : {}),
  }),
});
const stopShare = personal({
  ...shared,
  id: 'stop-share',
  things: (t) => [['stop-share', t.shareId]],
  operation: 'vault.share-revoke',
  words: ({ label }) => `sharing ${label} ended`,
  input: ({ shareId }) => ({ shareId }),
});
const withdrawPersonal = {
  ...shared,
  id: 'stop-personal',
  identity: (t: Resource) => [t.referenceId, t.preview],
  things: (t: Resource) => [['stop-personal', t.referenceId]],
  words: ({ label }: Resource) => `the credential ${label} was withdrawn`,
  input: ({ referenceId }: Resource) => ({ referenceId }),
};
const stopPersonal = personal({ ...withdrawPersonal, operation: 'vault.user-secret-revoke' });
const stopEmergency = personal({
  ...withdrawPersonal,
  id: 'stop-personal-emergency',
  operation: 'vault.user-secret-emergency-revoke',
});
