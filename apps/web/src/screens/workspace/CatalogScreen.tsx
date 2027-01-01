import type { ConfigReadSet } from '@openkit/app-api-schemas';
import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ChangeStatus, EarlierChanges } from '../../app/ChangeStatus';
import { defineForm } from '../../app/change-form';
import { useConnection, useCoreClient } from '../../app/core-client';
import { currentList, useSentChanges } from '../../app/sent-change';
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
  TextField,
} from '../../primitives';
import { DraftFileError } from '../chat/file-drafts';
import {
  useCurrentWorkspaceId,
  useWorkspaceCatalog,
  useWorkspaces,
  type WorkspaceCatalogSummary,
} from './data';
import { LightAppDefinitions } from './LightAppDefinitions';
import { SharedMcpPanel } from './SharedMcpPanel';
import { historyHome, SkillHistory, skillPath, versionPath } from './SkillHistory';
import { catalogHome, refreshCatalog, WorkspaceMcpRules } from './WorkspaceMcpRules';

type Workspace = { workspaceId: string };
type Skill = Workspace & { skillId: string };
type Proposal = Skill & { candidateId: string };
type Empty = Record<string, never>;
type Observed = { readSet: ConfigReadSet; current: string | null };
const common = { home: catalogHome, refresh: refreshCatalog };
const defaultPath = (t: Skill) => [...skillPath(t), 'default'];
const candidatePath = (t: Proposal) => [...skillPath(t), 'candidate', t.candidateId];
const select = defineForm<Skill & { digest: string }, Empty, Observed>()({
  ...common,
  id: 'catalog.skill-select',
  operation: 'catalog.skill-select',
  labels: {},
  identity: versionPath,
  things: (t) => [defaultPath(t), versionPath(t)],
  words: (t) => `the default version of ${t.skillId} was changed`,
  input: (t, _, b) => ({
    ...t,
    expectedCurrentDigest: b.revision.current,
    expectedReadSet: b.revision.readSet,
  }),
});
const pin = defineForm<Skill, Empty, Observed & { pin: string | null }>()({
  ...common,
  id: 'catalog.skill-pin',
  operation: 'catalog.skill-pin',
  labels: {},
  identity: skillPath,
  things: (t, _, b) => [
    [...skillPath(t), 'pin'],
    ...(!b.revision.pin && b.revision.current
      ? [versionPath({ ...t, digest: b.revision.current })]
      : []),
  ],
  words: (t, _, b) => t.skillId + (b.revision.pin ? ' was unpinned' : ' was pinned'),
  input: (t, _, b) => ({
    ...t,
    digest: b.revision.pin ? null : b.revision.current,
    expectedPinDigest: b.revision.pin,
    expectedReadSet: b.revision.readSet,
  }),
});
const withdraw = defineForm<Proposal, Empty, Observed>()({
  ...common,
  id: 'catalog.skill-candidate-withdraw',
  operation: 'catalog.skill-candidate-withdraw',
  labels: {},
  identity: candidatePath,
  things: (t) => [['withdraw', ...candidatePath(t)]],
  ...{ alsoBlocks: (t: Proposal) => [candidatePath(t)] },
  words: (t) => `the proposal for ${t.skillId} was withdrawn`,
  refusal:
    "Couldn't withdraw that proposal. The submitter or an authorized configuration owner can withdraw it; refresh the catalog before retrying.",
  input: ({ workspaceId, candidateId }, _, b) => ({
    workspaceId,
    candidateId,
    expectedReadSet: b.revision.readSet,
  }),
});
function decisionForm(decision: 'promoted' | 'rejected') {
  return defineForm<Proposal, Empty, Observed>()({
    ...common,
    id: `candidate.${decision}`,
    operation: 'catalog.skill-candidate-decide',
    labels: {},
    identity: candidatePath,
    things: (t) =>
      decision === 'promoted' ? [candidatePath(t), defaultPath(t)] : [candidatePath(t)],
    words: (t) => `the proposal for ${t.skillId} was ${decision}`,
    refusal: "Couldn't decide that Skill update.",
    input: ({ workspaceId, candidateId }, _, b) => ({
      workspaceId,
      candidateId,
      decision,
      expectedCurrentDigest: b.revision.current,
      expectedReadSet: b.revision.readSet,
    }),
  });
}
const promote = decisionForm('promoted'),
  reject = decisionForm('rejected');

type Selection = { files: File[]; folder: boolean };
type Upload = { selection: Selection | null };
async function tree(selection: Selection | null) {
  if (!selection) throw new DraftFileError('Choose a file.');
  try {
    if (selection.folder) return await filesToCatalogTree(selection.files);
    return [
      {
        kind: 'file' as const,
        path: 'SKILL.md',
        contentBase64: arrayBufferToBase64(await selection.files[0]!.arrayBuffer()),
      },
    ];
  } catch {
    throw new DraftFileError("Couldn't read the selected files. Choose them again.");
  }
}
const skillImport = defineForm<
  Workspace,
  Upload & { displayName: string; source: string; sourceSkillName: string },
  ConfigReadSet
>()({
  ...common,
  id: 'catalog.skill-import',
  dependsOn: { source: ['selection'], sourceSkillName: ['selection'] },
  operation: 'catalog.skill-import',
  labels: {
    displayName: 'Display name',
    source: 'Skill source',
    sourceSkillName: 'Skill name in source',
    selection: 'Skill files',
  },
  identity: (t) => [t.workspaceId],
  things: (t) => [['skill-import', t.workspaceId]],
  words: 'the Skill was imported',
  refusal: "Couldn't import that Skill.",
  input: async (t, v, b) => ({
    ...t,
    displayName: v.displayName.trim(),
    expectedReadSet: b.revision,
    ...(v.selection
      ? { activate: true, tree: await tree(v.selection) }
      : {
          activate: false,
          source: v.source.trim(),
          ...(v.sourceSkillName.trim() ? { sourceSkillName: v.sourceSkillName.trim() } : {}),
        }),
  }),
});
const submit = defineForm<Skill, Upload & { summary: string }, Observed>()({
  ...common,
  id: 'catalog.skill-candidate-submit',
  operation: 'catalog.skill-candidate-submit',
  labels: { selection: 'Skill files', summary: 'Candidate summary' },
  identity: skillPath,
  things: (t, _, b) => [
    [...skillPath(t), 'submission'],
    ...(b.revision.current ? [versionPath({ ...t, digest: b.revision.current })] : []),
  ],
  words: 'the Skill update was proposed',
  refusal: "Couldn't submit that Skill update.",
  input: async (t, v, b) => ({
    ...t,
    baseDigest: b.revision.current,
    expectedReadSet: b.revision.readSet,
    summary: v.summary.trim() || 'Proposed Skill update',
    tree: await tree(v.selection),
  }),
});
const pluginImport = defineForm<Workspace, Upload, ConfigReadSet>()({
  ...common,
  id: 'catalog.plugin-import',
  operation: 'catalog.plugin-import',
  labels: { selection: 'Package files' },
  identity: (t) => [t.workspaceId],
  things: (t) => [['plugin-import', t.workspaceId]],
  words: 'the plugin package was imported',
  refusal: "Couldn't import that plugin.",
  input: async (t, v, b) => ({
    ...t,
    install: true,
    expectedReadSet: b.revision,
    tree: await tree(v.selection),
  }),
});

/** Keep the native chooser on its own target. Only the form stores the selected files. */
function UploadButtons({
  bind,
  blocked,
  file,
  folder,
  choose,
}: {
  bind: () => {
    values: Upload;
    edit: (v: Upload) => void;
    send?: () => unknown;
    editable: boolean;
  };
  blocked: boolean;
  file?: [string, string];
  folder: [string, string];
  choose?: () => void;
}) {
  const form = bind();
  const selected = form.values.selection;
  const single = useRef<HTMLInputElement>(null),
    directory = useRef<HTMLInputElement>(null);
  function picker([label, name]: [string, string], multiple: boolean) {
    const input = multiple ? directory : single;
    const disabled = blocked || !form.send || (!!selected && selected.folder !== multiple);
    return (
      <>
        <input
          ref={input}
          type="file"
          multiple={multiple}
          accept={multiple ? undefined : '.md,text/markdown'}
          className="sr-only"
          aria-label={name}
          disabled={disabled || !!selected}
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = '';
            if (!files.length || disabled || selected) return;
            form.edit({ selection: { files, folder: multiple } });
            void bind().send?.();
          }}
        />
        <Button
          size="sm"
          isDisabled={disabled}
          onPress={() => {
            if (selected) {
              void form.send?.();
              return;
            }
            choose?.();
            if (multiple) {
              input.current?.setAttribute('webkitdirectory', '');
              input.current?.setAttribute('directory', '');
            }
            input.current?.click();
          }}
        >
          {label}
        </Button>
      </>
    );
  }
  return (
    <div className="flex min-w-0 flex-wrap gap-2">
      {file && picker(file, false)}
      {picker(folder, true)}
      {selected && (
        <>
          <span className="break-all">{selected.files[0]!.name}</span>
          {selected.files.length > 1 && <span>{selected.files.length} files</span>}
          <Button
            size="sm"
            variant="secondary"
            isDisabled={!form.editable}
            onPress={() => form.edit({ selection: null })}
          >
            Clear selection
          </Button>
        </>
      )}
    </div>
  );
}

/** Catalog reads and recovery notices stay visible independently of the selected row. */
export function CatalogScreen() {
  const workspaceId = useCurrentWorkspaceId();
  const workspaces = useWorkspaces();
  const catalog = useWorkspaceCatalog(workspaceId);
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const { checking, failed: disconnected } = useConnection();
  const writeBlocked =
    checking ||
    disconnected ||
    !workspaceId ||
    catalog.isFetching ||
    catalog.isError ||
    !catalog.data;

  const notices = workspaceId && (
    <>
      {changes
        .read()
        .filter((state) => state.home === catalogHome({ workspaceId }))
        .map((state) => (
          <ChangeStatus
            key={state.requestId}
            changes={changes}
            state={state}
            refresh={() => catalog.refetch({ throwOnError: true })}
            current={state.looked && catalog.isSuccess && currentList}
            refused={
              state.code === 'mcp_config_saved_activation_failed' ||
              state.code === 'mcp_config_saved_activation_unknown' ? (
                <InlineAlert message="The MCP configuration was saved. Check runtime status before making another change. This version may not be active." />
              ) : undefined
            }
          />
        ))}
      <EarlierChanges
        changes={changes}
        home={historyHome(workspaceId)}
        refresh={() =>
          cache.refetchQueries(
            { queryKey: ['skill-history', workspaceId], type: 'all' },
            { throwOnError: true }
          )
        }
      />
    </>
  );
  if (workspaces.isLoading || catalog.isLoading) {
    return (
      <Page>
        <PageHeader
          title="Catalog"
          subtitle="Skills, MCP servers, and Agent Plugins for this workspace."
          actions={
            disconnected ? <StatusLight tone="notice">Catalog may be stale</StatusLight> : null
          }
        />
        <Skeleton className="h-40" />
      </Page>
    );
  }

  if (catalog.isError && !catalog.data) {
    const retryBlocked = checking || disconnected || catalog.isFetching;
    return (
      <Page>
        <PageHeader
          title="Catalog"
          actions={
            disconnected ? <StatusLight tone="notice">Catalog may be stale</StatusLight> : null
          }
        />
        {notices}
        <fieldset disabled={retryBlocked} className="contents">
          <InlineAlert
            message="Couldn't load the catalog."
            onRetry={retryBlocked ? undefined : () => void catalog.refetch()}
          />
        </fieldset>
      </Page>
    );
  }

  const summary = catalog.data;
  return (
    <Page>
      <PageHeader
        title="Catalog"
        subtitle="Skills, MCP servers, and Agent Plugins supplied to workers in this workspace."
        actions={
          disconnected ? <StatusLight tone="notice">Catalog may be stale</StatusLight> : null
        }
      />

      {notices}
      {!workspaceId ? (
        <EmptyState
          icon="connect"
          title="Select a workspace"
          hint="Choose a workspace to manage its catalog."
        />
      ) : (
        summary && (
          <div key={workspaceId} className="flex flex-col gap-6">
            <LightAppDefinitions workspaceId={workspaceId} blocked={writeBlocked} />
            <CatalogContents
              workspaceId={workspaceId}
              summary={summary}
              writeBlocked={writeBlocked}
            />
            {catalog.isError && (
              <Button
                isDisabled={checking || disconnected || catalog.isFetching}
                onPress={() => void catalog.refetch()}
              >
                Refresh MCP bindings
              </Button>
            )}
          </div>
        )
      )}
    </Page>
  );
}

function CatalogContents({
  workspaceId,
  summary,
  writeBlocked,
}: {
  workspaceId: string;
  summary: WorkspaceCatalogSummary;
  writeBlocked: boolean;
}) {
  const changes = useSentChanges(useCoreClient());
  const cache = useQueryClient();
  const { readSet } = summary;
  const [historySkillId, setHistorySkillId] = useState<string | null>(null);
  const [chooser, setChooser] = useState<string | null>(null);
  const proposed = summary.candidates.filter((c) => c.disposition === 'proposed');
  const bindSkill = () =>
    changes.forms.bind(
      skillImport,
      { workspaceId },
      {
        revision: readSet,
        values: { displayName: '', source: '', sourceSkillName: '', selection: null },
      },
      cache
    );
  const bindPlugin = () =>
    changes.forms.bind(
      pluginImport,
      { workspaceId },
      { revision: readSet, values: { selection: null } },
      cache
    );
  const add = bindSkill();
  const { displayName, source, sourceSkillName, selection } = add.values;
  const disabled = writeBlocked || !add.editable;
  return (
    <>
      <Card>
        <h2 className="text-sm font-bold text-fg">Skills</h2>
        <p className="text-xs text-fg-muted">
          Import a SKILL.md file or a Skill folder. Browser uploads include regular files only; they
          cannot preserve executable flags or empty directories. Pinning keeps workers on that exact
          version. Proposed updates stay off the current pointer until promoted.
        </p>
        {summary?.skills.length ? (
          summary.skills.map((skill, index) => {
            const target = { workspaceId, skillId: skill.id };
            const revision = { readSet, current: skill.currentDigest };
            const pinning = changes.forms.bind(
              pin,
              target,
              { revision: { ...revision, pin: skill.pinDigest }, values: {} },
              cache
            );
            const bind = () =>
              changes.forms.bind(
                submit,
                target,
                { revision, values: { selection: null, summary: '' } },
                cache
              );
            const proposal = bind();
            const suffix =
              skill.id === (chooser ?? summary.skills[0]?.id) ? '' : ` for ${skill.id}`;
            return (
              <div key={skill.id} className="flex flex-col gap-2">
                <ListRow className="flex-wrap">
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-fg-strong">{skill.displayName}</p>
                    <p className="text-xs text-fg-muted">
                      {skill.pinDigest
                        ? `Pinned ${shortDigest(skill.pinDigest)}`
                        : (skill.currentDigest ?? 'No current version')}
                    </p>
                  </div>
                  <div className="flex min-w-0 shrink-0 flex-wrap gap-2">
                    <Button
                      size="sm"
                      aria-expanded={historySkillId === skill.id}
                      isDisabled={writeBlocked}
                      onPress={() =>
                        setHistorySkillId(historySkillId === skill.id ? null : skill.id)
                      }
                    >
                      {historySkillId === skill.id
                        ? 'Close Skill history'
                        : 'Inspect Skill history'}
                    </Button>
                    <Button
                      size="sm"
                      isDisabled={
                        writeBlocked || !pinning.send || (!skill.pinDigest && !skill.currentDigest)
                      }
                      onPress={() => void pinning.send?.()}
                    >
                      {skill.pinDigest ? 'Unpin' : 'Pin current'}
                    </Button>
                  </div>
                </ListRow>
                <div className="flex flex-col gap-2" data-held={proposal.locked}>
                  <TextField
                    label={index ? `Candidate summary for ${skill.id}` : 'Candidate summary'}
                    value={proposal.values.summary}
                    onChange={(summary) => proposal.edit({ summary })}
                    placeholder="Clarify the rollback section."
                    isDisabled={writeBlocked || !proposal.editable}
                  />
                  <UploadButtons
                    bind={bind}
                    blocked={writeBlocked}
                    choose={() => setChooser(skill.id)}
                    file={['Propose update', `Skill candidate markdown file${suffix}`]}
                    folder={['Propose folder update', `Skill candidate folder files${suffix}`]}
                  />
                </div>
                {historySkillId === skill.id ? (
                  <SkillHistory
                    key={`${workspaceId}:${skill.id}`}
                    workspaceId={workspaceId}
                    skillId={skill.id}
                    readSet={readSet}
                    blocked={writeBlocked}
                  />
                ) : null}
                {(skill.versions ?? []).map(({ digest }) => {
                  const version = changes.forms.bind(
                    select,
                    { ...target, digest },
                    { revision, values: {} },
                    cache
                  );
                  return (
                    <Button
                      key={digest}
                      size="sm"
                      isDisabled={writeBlocked || !version.send || digest === skill.currentDigest}
                      onPress={() => void version.send?.()}
                    >
                      {digest === skill.currentDigest ? 'Current ' : 'Use '}
                      {shortDigest(digest)}
                    </Button>
                  );
                })}
              </div>
            );
          })
        ) : (
          <EmptyState
            icon="file"
            title="No skills yet"
            hint="Upload a SKILL.md to add the first Skill."
          />
        )}
        {!summary.skills.length && (
          <TextField
            label="Candidate summary"
            value=""
            placeholder="Clarify the rollback section."
            isDisabled
          />
        )}
        {proposed.length ? (
          <div className="flex flex-col gap-2 pt-3">
            <h3 className="text-xs font-bold text-fg">Proposed updates</h3>
            {proposed.map((candidate) => {
              const target = { workspaceId, skillId: candidate.entryId, candidateId: candidate.id };
              const observed = {
                revision: {
                  readSet,
                  current:
                    summary.skills.find((s) => s.id === candidate.entryId)?.currentDigest ?? null,
                },
                values: {},
              };
              const actions = [
                changes.forms.bind(withdraw, target, observed, cache),
                changes.forms.bind(promote, target, observed, cache),
                changes.forms.bind(reject, target, observed, cache),
              ];
              return (
                <ListRow key={candidate.id}>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold text-fg-strong">{candidate.summary}</p>
                    <p className="text-xs text-fg-muted">
                      {`${candidate.entryId} · ${shortDigest(candidate.candidateDigest)}`}
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    {actions.map((action, index) => (
                      <Button
                        key={action.key}
                        size="sm"
                        isDisabled={writeBlocked || !action.send}
                        onPress={() => void action.send?.()}
                      >
                        {['Withdraw proposal', 'Promote', 'Reject'][index]}
                      </Button>
                    ))}
                  </div>
                </ListRow>
              );
            })}
          </div>
        ) : null}
        <div className="flex flex-col gap-3 pt-3" data-held={add.locked}>
          <TextField
            label="Display name"
            value={displayName}
            onChange={(displayName) => add.edit({ displayName })}
            placeholder="Team guidelines"
            isDisabled={disabled}
          />
          <TextField
            label="Skill source"
            value={source}
            onChange={(source) => add.edit({ source })}
            placeholder="Repository or Skill directory URL"
            isDisabled={disabled || !!selection}
          />
          <div className="flex flex-wrap gap-2">
            {[
              { label: 'Anthropic Skills', source: 'https://github.com/anthropics/skills' },
              { label: 'OpenAI Skills', source: 'https://github.com/openai/skills' },
              {
                label: 'OpenKit Skills',
                source: 'https://github.com/lingkaix/openkit/tree/main/skills',
              },
            ].map(({ label, source }) => (
              <Button
                key={source}
                size="sm"
                isDisabled={disabled || !!selection}
                onPress={() => add.edit({ source, sourceSkillName: '' })}
              >
                {label}
              </Button>
            ))}
          </div>
          <TextField
            label="Skill name in source"
            value={sourceSkillName}
            onChange={(sourceSkillName) => add.edit({ sourceSkillName })}
            placeholder="Required when the source contains several Skills"
            isDisabled={disabled || !!selection}
          />
          <p className="text-xs text-fg-muted">
            Load one Skill from a source, then select Use on its retained version.
          </p>
          <Button
            isDisabled={
              writeBlocked || !add.send || !displayName.trim() || !source.trim() || !!selection
            }
            onPress={() => void add.send?.()}
          >
            Load Skill
          </Button>
          <UploadButtons
            bind={bindSkill}
            blocked={writeBlocked || !displayName.trim()}
            file={['Import SKILL.md', 'Skill markdown file']}
            folder={['Import Skill folder', 'Skill folder files']}
          />
        </div>
      </Card>

      <Card>
        <h2 className="text-sm font-bold text-fg">MCP servers</h2>
        <p className="text-xs text-fg-muted">New configurations start inactive.</p>
        <WorkspaceMcpRules workspaceId={workspaceId} summary={summary} blocked={writeBlocked} />
      </Card>

      <SharedMcpPanel key={workspaceId} workspaceId={workspaceId} blocked={writeBlocked} />

      <Card>
        <h2 className="text-sm font-bold text-fg">Agent Plugins</h2>
        <p className="text-xs text-fg-muted">
          Import a plugin package directory that contains plugin.json. Native Codex plugin loading
          is not advertised without isolation proof.
        </p>
        {summary?.plugins.length ? (
          summary.plugins.map((plugin) => (
            <ListRow key={plugin.id}>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-fg-strong">{plugin.displayName}</p>
                <p className="text-xs text-fg-muted">
                  {`${plugin.memberCount} members · ${plugin.installedVersionDigest ?? 'not installed'}`}
                </p>
              </div>
            </ListRow>
          ))
        ) : (
          <EmptyState
            icon="file"
            title="No plugins"
            hint="Upload a plugin package directory to add a package."
          />
        )}
        <UploadButtons
          bind={bindPlugin}
          blocked={writeBlocked}
          folder={['Import plugin package', 'Plugin package files']}
        />
      </Card>
    </>
  );
}

/** Encodes one uploaded file as unpadded base64. */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

/** Shortens a sha256 digest for product copy. */
function shortDigest(digest: string): string {
  return digest.slice(7, 15);
}

/** Converts a selected folder file list into a catalog tree, stripping the top folder. Browser File API listings omit empty directories and executable bits; this projection does not invent them. */
async function filesToCatalogTree(
  files: readonly File[]
): Promise<Array<{ contentBase64?: string; kind: 'directory' | 'file'; path: string }>> {
  const relativePaths = files.map((file) => relativePluginPath(file));
  const prefix = commonPluginPrefix(relativePaths);
  const tree: Array<{ contentBase64?: string; kind: 'directory' | 'file'; path: string }> = [];
  const directories = new Set<string>();
  for (const [index, file] of files.entries()) {
    const relative = stripPluginPrefix(relativePaths[index] ?? file.name, prefix);
    if (!relative) continue;
    const parts = relative.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      const directory = parts.slice(0, depth).join('/');
      if (!directories.has(directory)) {
        directories.add(directory);
        tree.push({ kind: 'directory', path: directory });
      }
    }
    tree.push({
      contentBase64: arrayBufferToBase64(await file.arrayBuffer()),
      kind: 'file',
      path: relative,
    });
  }
  if (tree.length === 0) {
    throw new Error('Upload did not contain any files.');
  }
  return tree;
}

/** Returns the browser-relative path for one plugin file. */
function relativePluginPath(file: File): string {
  const relative = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
  return relative && relative.length > 0 ? relative : file.name;
}

/** Returns the shared top-level folder prefix, if every path has one. */
function commonPluginPrefix(paths: readonly string[]): string | null {
  const first = paths[0]?.split('/')[0];
  if (!first || paths.some((path) => !path.startsWith(`${first}/`))) {
    return null;
  }
  return first;
}

/** Strips the shared package folder from one relative path. */
function stripPluginPrefix(path: string, prefix: string | null): string {
  if (!prefix) return path;
  return path.slice(prefix.length + 1);
}
