import type { ConfigReadSet } from '@openkit/app-api-schemas';
import { LightAppDefinitionExportSchema, type OperationOutput } from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { LightAppSchemaInputSchema } from '@openkit/protocol/retained';
import type { QueryClient } from '@tanstack/react-query';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { changeKey, currentList, useSentChanges } from '../../app/sent-change';
import { ActionButton, Button, Card, InlineAlert, TextField } from '../../primitives';
import { DraftFileError } from '../chat/file-drafts';

/** An explicitly inspected parent; it applies only to the same authored catalog entry ID. */
interface DefinitionParent {
  entryId: string;
  digest: string;
}

type Empty = Record<string, never>;
type Space = { workspaceId: string };
type Entry = Space & { entryId: string };
type Selected = Entry & { digest: string; current: string | null; pin: string | null };
type Instance = Space & { appId: string; title: string };
const lightHome = (w: string) => changeKey('light-app', w);
const refusal =
  "Couldn't complete that Light App change. Refresh and inspect the current state before trying again.";
const listKey = (w: string) => ['light-apps', w, 'list'];
const definitions = (w: string) => ['light-app-definitions', w];
const definitionKey = (w: string, id: string) => ['definition', w, id];
async function refreshDefinitions(cache: QueryClient, target: Space | Entry) {
  const w = target.workspaceId;
  const kind = 'entryId' in target ? 'entry' : 'list';
  void cache.invalidateQueries({ queryKey: ['catalog', w] });
  void cache.invalidateQueries({
    queryKey: definitions(w),
    predicate: (q) => q.queryKey[2] !== kind,
  });
}
const action = {
  result: (t: Space | Entry) =>
    'entryId' in t
      ? [...definitions(t.workspaceId), 'entry', t.entryId]
      : [...definitions(t.workspaceId), 'list'],
  related: refreshDefinitions,
  refusal,
  home: (t: Space) => lightHome(t.workspaceId),
};
const entryIdentity = ({ workspaceId, entryId }: Entry) => [workspaceId, entryId];
const appPath = ({ workspaceId, appId }: Instance) => ['app', workspaceId, appId];
const liveAction = {
  ...action,
  result: ({ workspaceId, appId }: Instance) => ({
    all: [
      ['light-apps', workspaceId, appId],
      ['light-apps', workspaceId, appId, 'snapshots'],
    ] as const,
  }),
  related: (cache: QueryClient, { workspaceId }: Instance) =>
    Promise.all([
      cache.invalidateQueries({ queryKey: ['generative-presentation', workspaceId] }),
      cache.invalidateQueries({ queryKey: listKey(workspaceId) }),
    ]),
  identity: appPath,
  things: (t: Instance) => [appPath(t)],
  labels: {},
};
const activate = defineForm<Instance & DefinitionParent, Empty, { app: number; schema: number }>()({
  ...liveAction,
  id: 'apply-definition',
  operation: 'kernel.schema.activate',
  words: (t) => `the definition was applied to ${t.title}`,
  input: ({ workspaceId, appId, entryId, digest }, _, { revision: r }) => ({
    workspaceId,
    appId,
    entryId,
    digest,
    expectedAppRevision: r.app,
    expectedSchemaRevision: r.schema,
  }),
});
const rollback = defineForm<Instance & { snapshotId: string }, Empty, number>()({
  ...liveAction,
  id: 'restore-snapshot',
  operation: 'kernel.snapshots.rollback',
  words: (t) => `the snapshot was restored for ${t.title}`,
  input: ({ workspaceId, appId, snapshotId }, _, b) => ({
    workspaceId,
    appId,
    snapshotId,
    expectedAppRevision: b.revision,
  }),
});
const choice = { ...action, identity: entryIdentity, labels: {} };
const setDefault = defineForm<Selected, Empty, ConfigReadSet>()({
  ...choice,
  id: 'light-app.select',
  operation: 'catalog.light-app-select',
  words: (t) => `the default version of ${t.entryId} was changed`,
  things: (t) => [[...definitionKey(t.workspaceId, t.entryId), 'default']],
  input: ({ workspaceId, entryId, digest, current }, _, b) => ({
    workspaceId,
    entryId,
    digest,
    expectedCurrentDigest: current,
    expectedReadSet: b.revision,
  }),
});
function pinChoice(pin: boolean) {
  return defineForm<Selected, Empty, ConfigReadSet>()({
    ...choice,
    id: pin ? 'light-app.pin' : 'light-app.unpin',
    operation: 'catalog.light-app-pin',
    words: (t) => t.entryId + (pin ? ' was pinned' : ' was unpinned'),
    things: (t) => [[...definitionKey(t.workspaceId, t.entryId), 'pin']],
    input: ({ workspaceId, entryId, digest, pin: previous }, _, b) => ({
      workspaceId,
      entryId,
      digest: pin ? digest : null,
      expectedPinDigest: previous,
      expectedReadSet: b.revision,
    }),
  });
}
const setPin = pinChoice(true),
  clearPin = pinChoice(false);
const instantiate = defineForm<Selected, Empty, null>()({
  ...choice,
  result: ({ workspaceId }) => ({
    current(cache: QueryClient) {
      const [page, ...others] = cache
        .getQueryCache()
        .findAll({ queryKey: listKey(workspaceId), type: 'active' })
        .map((q) => q.queryKey);
      return page
        ? { all: [page, ...others] as const }
        : {
            queryKey: [...listKey(workspaceId), 1],
            queryFn: (signal: AbortSignal, client: CoreClient) =>
              client.operations['kernel.apps.list'](
                { workspaceId, page: 1, perPage: 100 },
                { signal }
              ),
          };
    },
  }),
  risk: 'duplicate' as const,
  id: 'light-app.create',

  operation: 'kernel.apps.instantiate',
  words: (t) => `a Light App was created from ${t.entryId}`,
  things: (t) => [['create', t.workspaceId, t.entryId]],
  input: ({ workspaceId, entryId, digest }) => ({ workspaceId, entryId, digest }),
});

type FileFields = { file: File | null; entryId: string };
type ImportFields = FileFields & { displayName: string; parent: DefinitionParent | null };
async function readJson(file: File | null) {
  if (!file) throw new DraftFileError('Choose a file.');
  try {
    return JSON.parse(await file.text()) as unknown;
  } catch {
    throw new DraftFileError("Couldn't read that JSON file.");
  }
}
const upload = {
  ...action,
  identity: ({ workspaceId }: Space) => [workspaceId],
  editableTarget: true,
  things: ({ workspaceId }: Space, v: FileFields) =>
    v.entryId ? [definitionKey(workspaceId, v.entryId)] : [['definition-import', workspaceId]],
};
const importDefinition = defineForm<Space, ImportFields, ConfigReadSet>()({
  risk: 'duplicate' as const,
  ...upload,
  id: 'light-app.import',
  dependsOn: { parent: ['entryId'] },
  operation: 'catalog.light-app-import',
  labels: {
    entryId: 'Catalog ID',
    displayName: 'Display name',
    file: 'Definition JSON file',
    parent: 'Parent version',
  },
  words: 'the Light App definition was imported',
  input: async ({ workspaceId }, { file, entryId, displayName, parent }, b) => {
    if (file && file.size > 256 * 1024)
      throw new DraftFileError('Choose a JSON file no larger than 256 KiB.');
    const parsed = LightAppSchemaInputSchema.safeParse(await readJson(file));
    if (!parsed.success) throw new DraftFileError('Choose a valid Light App definition JSON file.');
    return {
      workspaceId,
      entryId,
      displayName,
      expectedReadSet: b.revision,
      definition: parsed.data,
      selectDefault: false,
      ...(parent?.entryId === entryId ? { parentDigest: parent.digest } : {}),
    };
  },
});
type HistoryCheck = { file: File; data: OperationOutput<'catalog.light-app-export'> | null };
const importHistory = defineForm<Space & { check?: HistoryCheck }, FileFields, ConfigReadSet>()({
  risk: 'duplicate' as const,
  ...upload,
  id: 'light-app.history',
  operation: 'catalog.light-app-history-import',
  labels: { entryId: 'Catalog ID', file: 'Definition history JSON file' },
  words: 'the Light App history was imported',
  things: ({ workspaceId, check }, v) => {
    const id = v.entryId || (check?.file === v.file && check?.data?.entry.id);
    return id ? [definitionKey(workspaceId, id)] : [['definition-import', workspaceId]];
  },
  input: ({ workspaceId, check }, { file, entryId }, b) => {
    if (!check?.data || check.file !== file)
      throw new DraftFileError('Choose a valid Light App history export.');
    return {
      workspaceId,
      expectedReadSet: b.revision,
      export: check.data,
      ...(entryId ? { entryId } : {}),
    };
  },
});
function useImports(workspaceId: string, readSet: ConfigReadSet | undefined) {
  const { forms } = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const t = { workspaceId };
  const values = { entryId: '', file: null };
  const definition = forms.bind(
    importDefinition,
    t,
    readSet && { revision: readSet, values: { ...values, displayName: '', parent: null } },
    cache
  );
  // The destination may come from the file. Only a check of the selected file can
  // supply that identity, and the same parsed history supplies the eventual input.
  const [check, setCheck] = useState<HistoryCheck>();
  const history = forms.bind(
    importHistory,
    { ...t, check },
    readSet && { revision: readSet, values },
    cache
  );
  const file = history.values.file;
  useEffect(() => {
    if (!file) {
      setCheck(undefined);
      return;
    }
    let live = true;
    const finish = (data: HistoryCheck['data']) => {
      if (!live) return;
      live = false;
      clearTimeout(timer);
      setCheck({ file, data });
    };
    const timer = setTimeout(() => finish(null), 30000);
    void readJson(file)
      .then((raw) => LightAppDefinitionExportSchema.parse(raw))
      .then(finish, () => finish(null));
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [file]);
  return { definition, history, checked: check?.file === file ? check?.data : undefined };
}

/** Reusable definitions and explicit app activation in the existing Workspace Catalog. */
export function LightAppDefinitions({
  workspaceId,
  blocked,
}: {
  workspaceId: string;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const connection = useConnection();
  const [entryId, setEntryId] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['light-app-definitions', workspaceId, 'list'],
    queryFn: () => client.operations['catalog.light-app-list']({ workspaceId }),
    retry: false,
  });
  const changes = useSentChanges(client);
  const imports = useImports(workspaceId, list.data?.readSet);
  const readBlocked = blocked || connection.checking || connection.failed;
  const writeBlocked = readBlocked || list.isFetching || !list.isSuccess;
  return (
    <Card>
      <h2 className="text-sm font-bold text-fg">Light Apps</h2>
      <p className="text-xs text-fg-muted">
        Definitions are reusable templates. Importing, selecting a default, or pinning a version
        does not change live app data.
      </p>
      <Button
        size="sm"
        isDisabled={readBlocked || list.isFetching}
        onPress={() => void list.refetch()}
      >
        Refresh Light Apps
      </Button>
      {list.isPending ? <p>Loading Light App definitions…</p> : null}
      {list.isError ? (
        <InlineAlert message="Couldn't load Light App definitions. Refresh before making changes." />
      ) : null}
      <div className="flex flex-col gap-3">
        {list.data?.entries.map((entry) => (
          <Button
            key={entry.id}
            size="sm"
            isDisabled={readBlocked}
            onPress={() => {
              if (entry.id !== entryId && !imports.definition.locked)
                imports.definition.edit({ parent: null });
              setEntryId(entry.id);
            }}
          >
            Inspect definition {entry.displayName}
          </Button>
        ))}
        {list.isSuccess && !list.data.entries.length ? <p>No Light App definitions.</p> : null}
        <DefinitionImport imports={imports} blocked={writeBlocked} />
        {changes
          .read()
          .filter((s) => s.home === lightHome(workspaceId))
          .map((state) => (
            <ChangeStatus
              key={state.id}
              state={state}
              changes={changes}
              current={state.looked && currentList}
            />
          ))}
        {entryId ? (
          <DefinitionDetails
            key={`${workspaceId}:${entryId}`}
            workspaceId={workspaceId}
            entryId={entryId}
            onChooseVersion={(digest) => {
              if (!imports.definition.locked)
                imports.definition.edit({ parent: { entryId, digest } });
            }}
            blocked={writeBlocked}
          />
        ) : null}
      </div>
    </Card>
  );
}

/** Retains the selected file and authored names until an explicit successful import. */
function DefinitionImport({
  imports: { definition, history, checked },
  blocked,
}: {
  imports: ReturnType<typeof useImports>;
  blocked: boolean;
}) {
  const { entryId = '', displayName = '', file, parent } = definition.values;
  const { entryId: historyEntryId = '', file: historyFile } = history.values;
  const disabled = blocked || definition.locked;
  const historyDisabled = blocked || history.locked;
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <h3 className="text-sm font-bold text-fg">Import a definition</h3>
      <TextField
        label="Light App catalog ID"
        value={entryId}
        onChange={(entryId) => definition.edit({ entryId })}
        placeholder="customer-notes"
        description="Use the existing ID to add a version."
        isDisabled={disabled}
      />
      {parent?.entryId === entryId ? (
        <p className="break-all text-xs text-fg-muted">
          Parent version for {entryId}: {parent.digest}
        </p>
      ) : (
        <p className="text-xs text-fg-muted">
          Choose a retained version to use it as the parent when importing an update for the same
          catalog ID.
        </p>
      )}
      <TextField
        label="Light App display name"
        value={displayName}
        onChange={(displayName) => definition.edit({ displayName })}
        placeholder="Customer notes"
        isDisabled={disabled}
      />
      <label className="text-xs text-fg">
        Definition JSON file
        <input
          key={file ? 'selected' : 'empty'}
          type="file"
          accept=".json,application/json"
          disabled={disabled}
          onChange={(event) => {
            definition.edit({ file: event.target.files?.[0] ?? null });
          }}
        />
      </label>
      {file ? <p className="text-xs text-fg-muted">Selected file: {file.name}</p> : null}
      <Button
        size="sm"
        isDisabled={disabled || !definition.send || !file || !entryId || !displayName.trim()}
        onPress={() => void definition.send?.()}
      >
        Import definition
      </Button>
      <p className="text-xs text-fg-muted">
        Import history preserves its original versions, parents, actors and times. It does not
        select defaults or pins and contains no live app data.
      </p>
      <TextField
        label="History import catalog ID"
        value={historyEntryId}
        onChange={(entryId) => history.edit({ entryId })}
        placeholder="customer-notes"
        description="Leave empty to retain the exported ID."
        isDisabled={historyDisabled}
      />
      <label className="text-xs text-fg">
        Definition history JSON file
        <input
          key={historyFile ? 'selected' : 'empty'}
          type="file"
          accept=".json,application/json"
          disabled={historyDisabled}
          onChange={(event) => {
            history.edit({ file: event.target.files?.[0] ?? null });
          }}
        />
      </label>
      {historyFile ? (
        <p className="text-xs text-fg-muted">Selected history file: {historyFile.name}</p>
      ) : null}
      {historyFile &&
        (checked === null ? (
          <InlineAlert message="Choose a valid Light App history export." />
        ) : (
          <p className="text-xs text-fg-muted">
            {checked ? `Import into ${historyEntryId || checked.entry.id}` : 'Checking history…'}
          </p>
        ))}
      <Button
        size="sm"
        isDisabled={historyDisabled || !history.send || !checked}
        onPress={() => void history.send?.()}
      >
        Import definition history
      </Button>
    </div>
  );
}

/** Exact retained version inspection is independent of the app's active data. */
function DefinitionDetails({
  workspaceId,
  entryId,
  onChooseVersion,
  blocked,
}: {
  workspaceId: string;
  entryId: string;
  onChooseVersion: (digest: string) => void;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const [digest, setDigest] = useState<string | null>(null);
  const [download, setDownload] = useState<string | null>(null);
  const read = useQuery({
    queryKey: ['light-app-definitions', workspaceId, 'entry', entryId],
    queryFn: () => client.operations['catalog.light-app-read']({ workspaceId, entryId }),
    retry: false,
  });
  const version = read.data?.versions.find((item) => item.digest === digest);
  const disabled = blocked || read.isFetching || !read.isSuccess;
  const { forms } = useSentChanges(client);
  const cache = useQueryClient();
  const selection = {
    workspaceId,
    entryId,
    digest: version?.digest ?? '',
    current: read.data?.entry.currentDigest ?? null,
    pin: read.data?.pin?.digest ?? null,
  };
  const base = read.data && version ? { revision: read.data.readSet, values: {} } : undefined;
  const select = forms.bind(setDefault, selection, base, cache);
  const pin = forms.bind(setPin, selection, base, cache);
  const unpin = forms.bind(clearPin, selection, base, cache);
  const create = forms.bind(
    instantiate,
    selection,
    version ? { revision: null, values: {} } : undefined,
    cache
  );
  const unavailable = read.data?.entry.availability !== 'available';

  const [exportError, setExportError] = useState(false);
  const exportRead = useMutation({
    mutationFn: () => client.operations['catalog.light-app-export']({ workspaceId, entryId }),
    retry: false,
    onSuccess: (value) => {
      setExportError(false);
      setDownload(
        `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(value, null, 2))}`
      );
    },
    onError: () => setExportError(true),
  });
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <h3 className="text-sm font-bold text-fg">
        Definition: {read.data?.entry.displayName ?? entryId}
      </h3>
      <Button
        size="sm"
        isDisabled={blocked || read.isFetching}
        onPress={() => {
          setDownload(null);
          void read.refetch();
        }}
      >
        Refresh definition
      </Button>
      {read.isError ? (
        <InlineAlert message="Couldn't read this definition. Other definitions remain available." />
      ) : null}
      {read.data ? (
        <p className="text-xs text-fg-muted">
          Default: {read.data.entry.currentDigest ?? 'None'} · Pin:{' '}
          {read.data.pin?.digest ?? 'None'} · {read.data.entry.availability}
        </p>
      ) : null}
      {read.data?.versions.map((item) => (
        <Button
          key={item.digest}
          aria-label={`Choose version ${item.digest}`}
          size="sm"
          isDisabled={blocked || read.isFetching}
          onPress={() => {
            setDigest(item.digest);
            onChooseVersion(item.digest);
          }}
        >
          Choose version {item.digest.slice(7, 19)}
        </Button>
      ))}
      <Button
        size="sm"
        isDisabled={disabled || exportRead.isPending}
        onPress={() => exportRead.mutate()}
      >
        Export definition history
      </Button>
      {download ? (
        <a className="text-sm text-accent" href={download} download={`${entryId}-history.json`}>
          Download definition history
        </a>
      ) : null}
      {exportError ? <InlineAlert message="Couldn't export definition history." /> : null}
      {version ? (
        <>
          <p className="break-all text-xs text-fg-muted">Version: {version.digest}</p>
          <p className="break-all text-xs text-fg-muted">
            Parent: {version.parentDigest ?? 'None'}
          </p>
          <p className="text-xs text-fg-muted">
            Actor: {version.producer.kind} {version.producer.id}
          </p>
          <p className="text-xs text-fg-muted">Created: {version.createdAt}</p>
          <details>
            <summary className="text-sm text-fg">Read definition JSON</summary>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all text-xs text-fg-muted">
              {version.definitionJson}
            </pre>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              isDisabled={
                disabled || unavailable || !select.send || version.digest === selection.current
              }
              onPress={() => void select.send?.()}
            >
              Use as default
            </Button>
            <Button
              size="sm"
              isDisabled={disabled || unavailable || !pin.send || version.digest === selection.pin}
              onPress={() => void pin.send?.()}
            >
              Pin exact version
            </Button>
            <Button
              size="sm"
              isDisabled={disabled || !unpin.send || !selection.pin}
              onPress={() => void unpin.send?.()}
            >
              Unpin definition
            </Button>
            <Button
              size="sm"
              isDisabled={disabled || unavailable || !create.send}
              onPress={() => void create.send?.()}
            >
              Create Light App
            </Button>
          </div>
          <LiveApps
            key={`${entryId}:${version.digest}`}
            workspaceId={workspaceId}
            entryId={entryId}
            digest={version.digest}
            blocked={disabled || unavailable}
          />
        </>
      ) : null}
    </div>
  );
}

/** Paged live instances stay separate from reusable definition identity. */
function LiveApps({
  workspaceId,
  entryId,
  digest,
  blocked,
}: {
  workspaceId: string;
  entryId: string;
  digest: string;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const [appId, setAppId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const apps = useQuery({
    queryKey: [...listKey(workspaceId), page],
    queryFn: () => client.operations['kernel.apps.list']({ workspaceId, page, perPage: 100 }),
    retry: false,
  });
  const selected = apps.data?.items.find((app) => app.appId === appId);
  return (
    <div className="flex flex-col gap-3 border-t border-border pt-3">
      <h3 className="text-sm font-bold text-fg">Live apps</h3>
      <p className="text-xs text-fg-muted">
        Choose an app to apply the selected definition. Applying first saves an automatic snapshot.
        Definition selection alone leaves all app data unchanged.
      </p>
      <Button size="sm" isDisabled={blocked || apps.isFetching} onPress={() => void apps.refetch()}>
        Refresh live apps
      </Button>
      {apps.isError ? <InlineAlert message="Couldn't list live apps." /> : null}
      {apps.data?.items.map((app) => (
        <Button
          key={app.appId}
          size="sm"
          isDisabled={blocked || apps.isFetching}
          onPress={() => setAppId(app.appId)}
        >
          Inspect app {app.title}
        </Button>
      ))}
      {apps.isSuccess && !apps.data.items.length ? <p>No live apps.</p> : null}
      {apps.data && apps.data.totalPages > 1 ? (
        <div className="flex gap-2">
          <Button
            size="sm"
            isDisabled={blocked || apps.isFetching || page <= 1}
            onPress={() => {
              setAppId(null);
              setPage(page - 1);
            }}
          >
            Previous apps
          </Button>
          <p>
            Page {page} of {apps.data.totalPages}
          </p>
          <Button
            size="sm"
            isDisabled={blocked || apps.isFetching || page >= apps.data.totalPages}
            onPress={() => {
              setAppId(null);
              setPage(page + 1);
            }}
          >
            Next apps
          </Button>
        </div>
      ) : null}
      {appId && selected ? (
        <AppActivation
          key={`${workspaceId}:${appId}:${entryId}:${digest}`}
          workspaceId={workspaceId}
          appId={appId}
          listedRevision={selected.appRevision}
          entryId={entryId}
          digest={digest}
          blocked={blocked || apps.isFetching || !apps.isSuccess}
        />
      ) : null}
    </div>
  );
}

/** Captures restore consent with the exact app revision; changing any target remounts this scope. */
function AppActivation({
  workspaceId,
  appId,
  listedRevision,
  entryId,
  digest,
  blocked,
}: {
  workspaceId: string;
  appId: string;
  listedRevision: number | null;
  entryId: string;
  digest: string;
  blocked: boolean;
}) {
  const client = useCoreClient();
  const [restore, setRestore] = useState<
    { snapshotId: string; digest: string; appRevision: number } | 'changed' | null
  >(null);
  const app = useQuery({
    queryKey: ['light-apps', workspaceId, appId],
    queryFn: () => client.operations['kernel.apps.get']({ workspaceId, appId }),
    retry: false,
    staleTime: 0,
  });
  const snapshots = useQuery({
    queryKey: ['light-apps', workspaceId, appId, 'snapshots'],
    queryFn: () => client.operations['kernel.snapshots.list']({ workspaceId, appId }),
    retry: false,
  });
  const current = app.data;
  const behind =
    listedRevision != null && current?.appRevision != null && listedRevision > current.appRevision;
  const disabled = blocked || app.isFetching || !app.isSuccess || behind;
  const review = restore && restore !== 'changed' ? restore : null;
  const changed =
    review &&
    (behind ||
      current?.appRevision !== review.appRevision ||
      !snapshots.data?.snapshots.some(
        (s) => s.snapshotId === review.snapshotId && s.digest === review.digest
      ));
  if (changed) setRestore('changed');
  const { forms } = useSentChanges(client);
  const cache = useQueryClient();
  const target = { workspaceId, appId, title: current?.title || appId };
  const apply = forms.bind(
    activate,
    { ...target, entryId, digest },
    current?.appRevision != null && current.schemaRevision != null
      ? { revision: { app: current.appRevision, schema: current.schemaRevision }, values: {} }
      : undefined,
    cache
  );
  const revert = forms.bind(
    rollback,
    { ...target, snapshotId: review?.snapshotId ?? '' },
    current?.appRevision != null ? { revision: current.appRevision, values: {} } : undefined,
    cache
  );
  return (
    <div className="flex flex-col gap-3">
      <h4 className="text-sm font-bold text-fg">App: {current?.title ?? appId}</h4>
      <Button
        size="sm"
        isDisabled={blocked || app.isFetching || snapshots.isFetching}
        onPress={() => {
          void app.refetch();
          void snapshots.refetch();
        }}
      >
        Refresh selected app
      </Button>
      {behind ? <p role="alert">This app changed. Refresh the selected app to review it.</p> : null}
      {app.isError ? (
        <InlineAlert message="Couldn't read this app. Refresh before changing it." />
      ) : null}
      {current ? (
        <p className="break-all text-xs text-fg-muted">
          {current.lifecycle} · App revision {current.appRevision ?? 'Unknown'} · Schema revision{' '}
          {current.schemaRevision ?? 'Unknown'} · Format {current.kernelFormatVersion ?? 'Unknown'}{' '}
          · Active definition {current.definitionVersion ?? 'Unknown'}
        </p>
      ) : null}
      {current && current.appRevision === null ? (
        <p className="text-xs text-fg-muted">
          This app&apos;s revision is unknown. Refresh before changing it.
        </p>
      ) : null}
      {current?.lifecycle === 'unavailable' ? (
        <p className="text-xs text-fg-muted">
          This app is unavailable. Its data cannot be changed until its format and definition are
          usable.
        </p>
      ) : null}
      <Button
        size="sm"
        isDisabled={
          disabled ||
          !apply.send ||
          current?.lifecycle !== 'active' ||
          current?.appRevision == null ||
          current?.schemaRevision == null
        }
        onPress={() => {
          setRestore(null);
          void apply.send?.();
        }}
      >
        Apply definition to this app
      </Button>
      <h4 className="text-sm font-bold text-fg">Automatic snapshots</h4>
      {snapshots.isError ? (
        <InlineAlert message="Couldn't list this app's snapshots. App inspection remains available." />
      ) : null}
      {snapshots.isSuccess && !snapshots.data.snapshots.length ? (
        <p>No automatic snapshots.</p>
      ) : null}
      {snapshots.data?.snapshots.map(
        (snapshot: OperationOutput<'kernel.snapshots.list'>['snapshots'][number]) => (
          <div key={snapshot.snapshotId} className="flex flex-col gap-2">
            <p className="break-all text-xs text-fg-muted">
              {snapshot.createdAt} ·{' '}
              {snapshot.reason === 'definition-migration'
                ? 'Before definition change'
                : 'Before format upgrade'}{' '}
              · App revision {snapshot.appRevision} · Schema revision {snapshot.schemaRevision} ·
              Format {snapshot.kernelFormatVersion} · Definition {snapshot.definitionVersion}
            </p>
            <Button
              size="sm"
              aria-label={`Restore snapshot ${snapshot.snapshotId}`}
              isDisabled={
                disabled ||
                !revert.send ||
                snapshots.isFetching ||
                !snapshots.isSuccess ||
                current?.appRevision == null
              }
              onPress={() => {
                if (!current || current.appRevision == null) return;
                setRestore({
                  snapshotId: snapshot.snapshotId,
                  digest: snapshot.digest,
                  appRevision: current.appRevision,
                });
              }}
            >
              Restore snapshot {snapshot.snapshotId.slice(0, 8)}
            </Button>
          </div>
        )
      )}
      {restore === 'changed' && !behind ? (
        <p role="alert">
          The app or snapshot changed. Review the snapshot again before restoring it.
        </p>
      ) : null}
      {review && !changed ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm text-negative-fg">
            Restore snapshot {review.snapshotId} for {current?.title ?? appId}. All data changes
            after this snapshot will be discarded. The saved definition and format will also be
            restored.
          </p>
          <Button
            size="sm"
            variant="negative"
            isDisabled={disabled || snapshots.isFetching || !snapshots.isSuccess || !revert.send}
            onPress={() => {
              setRestore(null);
              void revert.send?.();
            }}
          >
            Confirm restore and discard later data
          </Button>
          <ActionButton size="sm" isQuiet onPress={() => setRestore(null)}>
            Cancel restore
          </ActionButton>
        </div>
      ) : null}
    </div>
  );
}
