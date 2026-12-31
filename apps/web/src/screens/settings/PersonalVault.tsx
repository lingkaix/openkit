import type { CredentialHolders, OperationOutput } from '@openkit/app-api-schemas';
import { VaultFieldTypeSchema } from '@openkit/app-api-schemas';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useConnection, useCoreClient } from '../../app/core-client';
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
  | { kind: 'take back'; share: Share };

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
  return (
    <>
      <Button size="sm" variant="secondary" isDisabled={disabled} onPress={() => setOpen(true)}>
        Show value
      </Button>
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
  const { operations } = useCoreClient();
  const [result, setResult] = useState<OperationOutput<'vault.user-secret-reveal'> | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function show() {
    if (busy || result || failed) return;
    setBusy(true);
    try {
      setResult(
        workspaceId
          ? await operations['vault.secret-reveal']({ workspaceId, referenceId, confirmed: true })
          : await operations['vault.user-secret-reveal']({ referenceId, confirmed: true })
      );
    } catch {
      setFailed(true);
    }
  }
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
        {failed ? <InlineAlert message="Could not show the value." /> : null}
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
          {!result && !failed ? (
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
  const { operations } = useCoreClient();
  const { failed } = useConnection();
  const cache = useQueryClient();
  const [action, setAction] = useState<Action | null>(null);
  const [message, setMessage] = useState('');
  const inventory = useQuery({
    queryKey: ['settings', 'personal-vault'],
    queryFn: async () => {
      const [items, shares, history] = await Promise.all([
        operations['vault.user-reference-list']({}),
        operations['vault.share-list']({}),
        operations['vault.user-use-list']({}),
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
              onPress={() => setAction({ kind: 'take back', share })}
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
          action={action}
          workspaceId={workspaceId}
          close={() => setAction(null)}
          done={(status) => {
            void cache.invalidateQueries({ queryKey: ['settings', 'vault-workspace-shares'] });
            setMessage(status);
            setAction(null);
            void inventory.refetch();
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
  const { operations } = useCoreClient();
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
  const [name, setName] = useState(item?.displayName ?? '');
  const [values, setValues] = useState<Record<string, string>>({});
  const [visible, setVisible] = useState(item?.peopleMaySee ?? false);
  const [hold, setHold] = useState(kind === 'share' ? false : (item?.workersMayHold ?? false));
  const [target, setTarget] = useState(
    options.find((option) => option.id === workspaceId)?.id ?? options[0]?.id
  );
  const [all, setAll] = useState(false);
  const [expiry, setExpiry] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [emergency, setEmergency] = useState(false);
  const preview = useQuery({
    queryKey: ['settings', 'personal-vault', 'holders', referenceId],
    enabled: kind === 'holders',
    queryFn: () => operations['vault.user-withdrawal-preview']({ referenceId }),
  });
  const fields = item?.fields ?? [{ id: 'value', type: 'concealed' as const }];
  const entering = kind === 'add' || kind === 'replace';
  async function apply(stop = false) {
    if (busy) return;
    setBusy(true);
    try {
      switch (action.kind) {
        case 'add':
          await operations['vault.user-secret-create']({
            displayName: name,
            secretKind: 'api-key',
            material: values.value,
            peopleMaySee: visible,
            workersMayHold: hold,
          });
          break;
        case 'replace':
          await operations['vault.user-secret-rotate']({
            referenceId,
            fields: fields.map(({ id, type }) =>
              type === 'file'
                ? { id, type, base64: values[id]! }
                : {
                    id,
                    type: VaultFieldTypeSchema.exclude(['file']).parse(type),
                    value: values[id]!,
                  }
            ),
            peopleMaySee: visible,
            workersMayHold: hold,
          });
          break;
        case 'edit':
          await operations['vault.user-secret-edit']({
            referenceId,
            displayName: name,
            ...(item?.peopleMaySee && !visible ? { peopleMaySee: false } : {}),
            ...(item?.workersMayHold && !hold ? { workersMayHold: false } : {}),
          });
          break;
        case 'share':
          await operations['vault.share-create']({
            referenceId,
            workspaceId: target!,
            audience: all ? 'workspace' : 'own-work',
            workersMayHold: hold,
            ...(expiry ? { expiresAt: new Date(expiry).toISOString() } : {}),
          });
          break;
        case 'take back': {
          const result = await operations['vault.share-revoke']({ shareId: action.share.shareId });
          done(`Share ended. Who may still have it — ${holders(result.keptByTurns)}`);
          return;
        }
        case 'holders': {
          const result = stop
            ? await operations['vault.user-secret-emergency-revoke']({ referenceId })
            : await operations['vault.user-secret-revoke']({ referenceId });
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
          return;
        }
      }
      done('Saved.');
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }
  return (
    <Modal
      isOpen
      onOpenChange={(next) => {
        if (!next && !busy) close();
      }}
    >
      <Dialog title={titles[kind]}>
        {item ? <p>{item.displayName ?? referenceId}</p> : null}
        {failed ? (
          <InlineAlert message="Couldn't confirm the change. Close and check the inventory before trying again." />
        ) : null}
        {kind === 'add' || kind === 'edit' ? (
          <TextField label="Name" value={name} onChange={setName} />
        ) : null}
        {entering
          ? fields.map(({ id, type }) => (
              <TextField
                key={id}
                type="password"
                autoComplete="off"
                label={kind === 'add' ? 'Secret value' : id + (type === 'file' ? ' (base64)' : '')}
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
              selectedKey={target ?? null}
              onSelectionChange={(key) => setTarget(String(key))}
            />
            <Switch isSelected={all} onChange={setAll}>
              Allow work for all members instead of just my work
            </Switch>
            <TextField
              label="Expires at (optional, ISO date and time)"
              value={expiry}
              onChange={setExpiry}
            />
          </>
        ) : null}
        {kind === 'edit' || entering ? (
          <Switch
            isSelected={visible}
            isDisabled={kind === 'edit' && !item?.peopleMaySee}
            onChange={setVisible}
          >
            Allow showing this value
          </Switch>
        ) : null}
        {kind === 'edit' || entering || kind === 'share' ? (
          <Switch
            isSelected={hold}
            isDisabled={(kind === 'edit' || kind === 'share') && !item?.workersMayHold}
            onChange={setHold}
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
          <Button isDisabled={busy} onPress={close}>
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
                onPress={() => (emergency ? apply(true) : setEmergency(true))}
              >
                {emergency ? 'Confirm emergency withdrawal' : 'Emergency withdrawal'}
              </Button>
            </>
          ) : (
            <Button
              variant="accent"
              isDisabled={
                busy ||
                failed ||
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
