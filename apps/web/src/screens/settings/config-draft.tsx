import {
  formatSubscriptionInstanceId,
  ProviderSubscriptionAccountSlotIdSchema,
  sameConfigReadSet,
  selectReviewedWriteReadSet,
} from '@openkit/app-api-schemas';
import type { CoreClient } from '@openkit/core-client';
import { type QueryKey, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ChangeStatus } from '../../app/ChangeStatus';
import { defineForm, fetchProjection } from '../../app/change-form';
import { sha256DigestOfUtf8 } from '../../app/content-digest';
import { BlockedBy, DraftConflictNotice } from '../../app/DraftConflictNotice';
import {
  type ChangeSnapshot,
  type ConfigValidate,
  type Preview,
  sentChanges,
  useSentChanges,
} from '../../app/sent-change';
import { Button, InlineAlert, TextField } from '../../primitives';
import { redactSecretShapedText } from './secret-safe';
import { compareFields, useRecipient } from './setting-forms';

export type ConfigReadResult = Awaited<ReturnType<CoreClient['operations']['config.read']>>;
export type ConfigListResult = Awaited<ReturnType<CoreClient['operations']['config.list']>>;
export type ConfigValidateResult = Awaited<ReturnType<CoreClient['operations']['config.validate']>>;
export type ConfigApplyResult = Awaited<ReturnType<CoreClient['operations']['config.apply']>>;
export type ConfigBundleApplyResult = Awaited<
  ReturnType<CoreClient['operations']['config.bundle-apply']>
>;
export type ConfigEntityKey = ConfigReadResult['key'];
export type ConfigKindId = ConfigEntityKey['kind'];
export type ConfigScopeKind = ConfigEntityKey['scopeKind'];
export type ConfigRevisionSummary = ConfigListResult['items'][number];
export type ConfigFieldHorizon = ConfigApplyResult['horizons'][number];
export type ConfigExtensionWarning = ConfigApplyResult['warnings'][number];
export type ConfigProviderKeyBinding = NonNullable<ConfigReadResult['providerKeyBinding']>;
export type ConfigReadSet = NonNullable<ConfigReadResult['readSet']>;

export interface ConfigSource {
  readonly key: ConfigEntityKey;
  readonly targetGeneration: string;
  readonly currentRevisionId: string | null;
  readonly selectedRevision: ConfigRevisionSummary | null;
  readonly document: Record<string, unknown> | null;
  readonly providerKeyBinding?: ConfigProviderKeyBinding;
  readonly readSet?: ConfigReadSet;
  readonly content: string;
  readonly exists: boolean;
}

type Snapshot<T> = { base: ConfigSource; value: T };

class InvalidConfigSource extends Error {}

export function serverConfigKey(kind: ConfigKindId, instanceId = 'default'): ConfigEntityKey {
  return { scopeKind: 'server', ownerId: 'server', kind, instanceId };
}

export function workspaceConfigKey(
  workspaceId: string,
  kind: ConfigKindId,
  instanceId = 'default'
): ConfigEntityKey {
  return { scopeKind: 'workspace', ownerId: workspaceId, kind, instanceId };
}

export function configKeyId(key: ConfigEntityKey): string {
  return `${key.scopeKind}:${key.ownerId}:${key.kind}:${key.instanceId}`;
}

export function sameConfigKey(
  left: ConfigEntityKey | null | undefined,
  right: ConfigEntityKey | null | undefined
): boolean {
  return Boolean(
    left &&
      right &&
      left.scopeKind === right.scopeKind &&
      left.ownerId === right.ownerId &&
      left.kind === right.kind &&
      left.instanceId === right.instanceId
  );
}

export function configKindLabel(kind: ConfigKindId): string {
  switch (kind) {
    case 'server.runtime':
      return 'Server runtime';
    case 'gateway':
      return 'Gateway';
    case 'model-presets':
      return 'Model presets';
    case 'model-catalog':
      return 'Model catalog';
    case 'provider':
      return 'Provider';
    case 'subscription':
      return 'Subscription';
    case 'local-ai':
      return 'Local AI';
    case 'agent':
      return 'Agent';
    case 'internal-roles':
      return 'Internal roles';
    case 'policy':
      return 'Policy';
    case 'workspace.settings':
      return 'Workspace settings';
    case 'workspace.data-sources':
      return 'Workspace data sources';
    case 'user.preferences':
      return 'User preferences';
    case 'supply.catalog':
      return 'Supply catalog';
  }
}

export function configEntityLabel(key: ConfigEntityKey, scopeName?: string): string {
  const kindText = configKindLabel(key.kind);
  const instanceText = key.instanceId !== 'default' ? ` · ${key.instanceId}` : '';
  const scopeText =
    key.scopeKind === 'workspace' && scopeName
      ? ` · ${scopeName}`
      : key.scopeKind === 'workspace'
        ? ` · ${key.ownerId}`
        : '';
  return `${kindText}${instanceText}${scopeText}`;
}

export function configScopeLabel(scopeKind: ConfigScopeKind): string {
  switch (scopeKind) {
    case 'server':
      return 'Server';
    case 'workspace':
      return 'Workspaces';
    case 'user':
      return 'Personal';
  }
}

export function configDocumentVersion(kind: ConfigKindId): 1 | 2 {
  switch (kind) {
    case 'provider':
    case 'agent':
    case 'workspace.settings':
    case 'workspace.data-sources':
    case 'supply.catalog':
      return 2;
    default:
      return 1;
  }
}

export function horizonLabel(horizon: ConfigFieldHorizon['horizon']): string {
  switch (horizon) {
    case 'immediate':
      return 'Applies right away';
    case 'turn-admission':
      return 'Applies to new turns';
    case 'sandbox-quiescence':
      return 'Applies to new sandboxes';
    case 'process-restart':
      return 'Restart required to take effect';
  }
}

export function summarizeActivationHorizons(horizons: readonly ConfigFieldHorizon[]): {
  readonly summary: string;
  readonly requiresRestart: boolean;
  readonly labels: readonly string[];
} {
  if (horizons.length === 0) {
    return {
      summary: 'Saved and active.',
      requiresRestart: false,
      labels: [],
    };
  }
  const seen = new Set<ConfigFieldHorizon['horizon']>();
  const labels: string[] = [];
  for (const entry of horizons) {
    if (seen.has(entry.horizon)) continue;
    seen.add(entry.horizon);
    labels.push(horizonLabel(entry.horizon));
  }
  const requiresRestart = seen.has('process-restart');
  return {
    summary: labels.join(' · '),
    requiresRestart,
    labels,
  };
}

/** Renders server-reported activation horizons and located extension warnings. */
export function ActivationNotices({
  horizons = [],
  warnings = [],
}: {
  horizons?: readonly ConfigFieldHorizon[];
  warnings?: readonly ConfigExtensionWarning[];
}) {
  const { summary } = summarizeActivationHorizons(horizons);
  const seenWarnings = new Set<string>();
  const uniqueWarnings: string[] = [];
  for (const warning of warnings) {
    const text = redactSecretShapedText(
      warning.path ? `${warning.path}: ${warning.message}` : warning.message
    );
    if (seenWarnings.has(text)) continue;
    seenWarnings.add(text);
    uniqueWarnings.push(text);
  }
  return (
    <div className="flex flex-col gap-1.5">
      <p role="status" className="text-xs text-fg-muted">
        {summary}
      </p>
      {uniqueWarnings.map((text) => (
        <InlineAlert key={text} variant="notice" message={text} />
      ))}
    </div>
  );
}

export function formatConfigDocument(document: Record<string, unknown>): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function formatProviderKeyBinding(binding: ConfigProviderKeyBinding): string {
  switch (binding.state) {
    case 'active':
      return `version ${binding.materialVersion} (${binding.secretRef})`;
    case 'revoked':
      return `already revoked (${binding.secretRef})`;
    case 'absent':
      return `none (${binding.secretRef})`;
  }
}

export function externalErasureNotice(erasure: NonNullable<ConfigApplyResult['externalErasure']>): {
  readonly variant: 'status' | 'notice';
  readonly text: string;
} {
  switch (erasure.status) {
    case 'confirmed':
      return {
        variant: 'status',
        text: 'Saved API key withdrawn and erased from Vault storage.',
      };
    case 'failed':
      return {
        variant: 'notice',
        text: 'Provider removed and key withdrawn, but Vault backend erasure failed. Check the Vault.',
      };
    case 'unknown':
      return {
        variant: 'notice',
        text: 'Provider removed and key withdrawn, but Vault backend erasure outcome is unknown. Check the Vault.',
      };
  }
}

/** Reads one or more standing configuration sources together before review. */
export async function readConfigSources(
  client: CoreClient,
  keys: readonly ConfigEntityKey[]
): Promise<readonly ConfigSource[]> {
  const sources: ConfigSource[] = [];
  for (const key of keys) {
    const read = await client.operations['config.read']({ key });
    if (!sameConfigKey(read.key, key)) {
      throw new Error('Configuration source unavailable.');
    }
    sources.push(configSourceFromRead(read));
  }
  return sources;
}

export function subscriptionKey(provider: 'openai-codex' | 'xai', slot: string) {
  return configKeyId(serverConfigKey('subscription', formatSubscriptionInstanceId(provider, slot)));
}

// A partially typed slot has no configuration identity to reserve yet.
export function subscriptionTargets(provider: 'openai-codex' | 'xai', slot: string) {
  return ProviderSubscriptionAccountSlotIdSchema.safeParse(slot).success
    ? [[subscriptionKey(provider, slot)]]
    : [];
}

/** Read the named slot before the person approves creation or recreation. */
export function useSubscriptionCreationBase(
  client: CoreClient,
  provider: 'openai-codex' | 'xai',
  slot: string,
  enabled: boolean
) {
  const valid = ProviderSubscriptionAccountSlotIdSchema.safeParse(slot).success;
  const review = useQuery({
    queryKey: ['settings', 'subscription-create', provider, slot],
    enabled: enabled && valid,
    gcTime: 0,
    retry: false,
    queryFn: async () => {
      const key = serverConfigKey('subscription', formatSubscriptionInstanceId(provider, slot));
      const [source] = await readConfigSources(client, [key]);
      if (!source || source.exists) throw new Error('The account slot already exists.');
      return reviewedBase(source);
    },
  });
  return review;
}

export interface ReviewedConfigEntry {
  readonly key: ConfigEntityKey;
  readonly remove: boolean;
  readonly text: string | null;
  readonly expectedProviderKey?: ConfigProviderKeyBinding;
  readonly source: ConfigSource;
  readonly expectedReadSet?: ConfigReadSet;
}

function reviewedBase(source: ConfigSource) {
  if (!source.readSet)
    throw new InvalidConfigSource('Refresh the current configuration before saving.');
  return source.readSet;
}

export type SettingsChangeNoticeScope = 'gateway' | 'configuration';

type ConfigTarget = {
  queryKey?: QueryKey;
  removing?: string;
  keys: ConfigEntityKey[];
  priorBinding?: string;
};
export type ConfigWrite = { entries: readonly ReviewedConfigEntry[]; reason: string };

export async function prepareDocument(
  entry: ReviewedConfigEntry,
  reason: string,
  validate: ConfigValidate,
  report?: (result: ConfigValidateResult) => void
) {
  const { key, remove, text, expectedProviderKey, source } = entry;
  const base = reviewedBase(source);
  const checked = await validate({ key, remove, text, expectedRevisionId: base.expectedRevision });
  report?.(checked);
  const expectedReadSet = selectReviewedWriteReadSet(base, checked);
  return {
    key,
    reason,
    remove,
    text,
    expectedReadSet,
    ...(expectedProviderKey ? { expectedProviderKey } : {}),
  };
}
export async function prepareBundle({ entries, reason }: ConfigWrite, preview: Preview) {
  const first = entries[0]!;
  const { scopeKind, ownerId } = first.key;
  const documents = [];
  const files: Record<string, string> = {};
  const expectedReadSets: Record<string, ConfigReadSet> = {};
  for (const entry of entries) {
    if (entry.remove || entry.text === null) throw new InvalidConfigSource();
    const { kind, instanceId } = entry.key;
    const id = `${kind}/${instanceId}`;
    const path = `${id}.json`;
    documents.push({
      kind,
      instanceId,
      path,
      documentVersion: configDocumentVersion(kind),
      ...(await sha256DigestOfUtf8(entry.text)),
    });
    files[path] = entry.text;
    expectedReadSets[id] = reviewedBase(entry.source);
  }
  const input = {
    scopeKind,
    ownerId,
    reason,
    manifest: { schemaVersion: 1 as const, requiredFeatures: [], scopeKind, documents },
    files,
    bindings: { credentials: {}, principals: {}, resources: {} },
  };
  const checked = await preview({ ...input, expectedReadSets, dryRun: true });
  if (!checked.reviewDigest) throw new InvalidConfigSource();
  return {
    ...input,
    reviewDigest: checked.reviewDigest,
    dryRun: false,
    expectedReadSets: Object.fromEntries(
      checked.results.map(({ key, readSet }) => [`${key.kind}/${key.instanceId}`, readSet])
    ),
  };
}

export function ConfigurationNotices({
  client,
  scope,
  disconnected = false,
  onChanged,
}: {
  client: CoreClient;
  scope: SettingsChangeNoticeScope;
  disconnected?: boolean;
  onChanged: () => void;
}) {
  const changes = useSentChanges(client);
  return changes
    .read()
    .filter(
      (s) =>
        s.home === scope &&
        (s.phase === 'unknown' || s.phase === 'checking' || s.phase === 'confirmed')
    )
    .map((state) => (
      <ConfigurationNotice
        key={state.requestId}
        client={client}
        state={state}
        disconnected={disconnected}
        onChanged={onChanged}
      />
    ));
}

function ConfigurationNotice({
  client,
  state,
  disconnected,
  onChanged,
}: {
  client: CoreClient;
  state: ChangeSnapshot;
  disconnected: boolean;
  onChanged: () => void;
}) {
  const changes = sentChanges(client);
  const cache = useQueryClient();
  const target = state.context as ConfigTarget | undefined;
  const [fresh, setFresh] = useState('');
  const [summary, setSummary] = useState<string[]>([]);
  const pending = useRef(state.phase !== 'confirmed');
  const removal = useRef(target?.removing);
  useEffect(() => {
    if (!pending.current || state.phase !== 'confirmed') return;
    pending.current = false;
    if (state.verb === 'remove-provider') {
      if (removal.current) {
        setSummary([
          removal.current +
            " was removed. We don't know if its saved API key was erased. Check the Vault.",
        ]);
        onChanged();
      }
      return;
    }
    onChanged();
    if (!state.revisions?.length) return;
    const revisions = state.revisions;
    const saved = revisions.map(({ key, revisionId }) => {
      const name =
        state.verb === 'guided-profile'
          ? `Create subscription provider ${key.instanceId}`
          : configEntityLabel(key);
      return `${name} saved · revision ${revisionId}.`;
    });
    setSummary(saved);
    void readConfigSources(
      client,
      revisions.map((r) => r.key)
    ).then(
      (rows) => {
        setSummary(
          saved.concat(
            rows.flatMap((r, index) =>
              r.currentRevisionId === revisions[index]?.revisionId
                ? []
                : [
                    configEntityLabel(r.key) +
                      (r.exists ? ' has since changed.' : ' has since been removed.'),
                  ]
            )
          )
        );
      },
      () => setSummary([...saved, 'Could not read the current setting.'])
    );
  }, [state, client, onChanged]);
  if (state.phase === 'confirmed' && changes.forms.retryRead(state))
    return <ChangeStatus changes={changes} state={state} />;
  if (state.phase === 'confirmed')
    return summary.length ? (
      <InlineAlert
        variant="notice"
        message={summary.join(' ')}
        action={
          <Button size="sm" variant="secondary" onPress={() => changes.dismiss(state.key)}>
            Dismiss
          </Button>
        }
      />
    ) : null;
  const mismatch = state.requiresKey && state.code === 'idempotency_key_conflict';
  const needsKey = state.requiresKey && state.repeatable;
  async function refresh() {
    if (!target) return;
    // The notice and the editor must see the same current revision. The bound
    // draft keeps its reviewed base even when this read moves the query ahead.
    const rows = target.queryKey
      ? [
          configSourceFromRead(
            await cache.fetchQuery({
              queryKey: target.queryKey,
              staleTime: 0,
              gcTime: 0,
              retry: false,
              queryFn: () => client.operations['config.read']({ key: target.keys[0]! }),
            })
          ),
        ]
      : await readConfigSources(client, target.keys);

    setSummary(
      rows.map((row) =>
        target?.removing && !row.exists
          ? `${target.removing} is no longer in the list.`
          : target?.priorBinding
            ? `Previous key: ${target.priorBinding}. Current key: ${row.providerKeyBinding ? formatProviderKeyBinding(row.providerKeyBinding) : 'None'}.`
            : `${configEntityLabel(row.key)}: ${row.exists ? `revision ${row.currentRevisionId}` : 'Not created'}.`
      )
    );
  }
  return (
    <ChangeStatus
      changes={changes}
      state={state}
      refresh={target ? refresh : undefined}
      allowRepeat={!disconnected && !state.requiresKey}
      current={
        <>
          {state.looked ? summary.map((line) => <p key={line}>{line}</p>) : null}
          {mismatch ? (
            <p>
              This is not the same key as before. We still don't know if the first save went
              through.
            </p>
          ) : null}
          {needsKey ? (
            <>
              <TextField
                type="password"
                autoComplete="off"
                label="Enter the same API key again"
                value={fresh}
                isDisabled={state.phase !== 'unknown'}
                onChange={setFresh}
              />
              <Button
                variant="secondary"
                size="sm"
                isDisabled={disconnected || state.phase !== 'unknown' || !fresh.trim()}
                onPress={() => {
                  setFresh('');
                  void changes.repeat(state.key, fresh.trim());
                }}
              >
                Send the same again
              </Button>
            </>
          ) : null}
        </>
      }
    />
  );
}

export interface DraftConfirmationRecord {
  readonly key: ConfigEntityKey;
  readonly targetGeneration: string;
  readonly baseRevisionId: string | null;
  readonly draft: string;
}

/**
 * Binds an explicit user confirmation to one exact reviewed target and draft text.
 * Any change to the draft, target key, base revision, or target generation invalidates it.
 */
export function useDraftConfirmation() {
  const [confirmed, setConfirmed] = useState<DraftConfirmationRecord | null>(null);
  const confirm = useCallback((source: ConfigSource, draft: string) => {
    setConfirmed({
      key: source.key,
      targetGeneration: source.targetGeneration,
      baseRevisionId: source.currentRevisionId,
      draft,
    });
  }, []);
  const clear = useCallback(() => {
    setConfirmed(null);
  }, []);
  const isConfirmedFor = useCallback(
    (source: ConfigSource | null | undefined, draft: string): boolean =>
      Boolean(
        confirmed &&
          source &&
          sameConfigKey(confirmed.key, source.key) &&
          confirmed.targetGeneration === source.targetGeneration &&
          confirmed.baseRevisionId === source.currentRevisionId &&
          confirmed.draft === draft
      ),
    [confirmed]
  );
  return { confirmed, confirm, clear, isConfirmedFor };
}

/** Formats canonical JSON text from an authorized `config.read` response. */
export function configSourceFromRead(
  read: ConfigReadResult,
  defaultContent?: string
): ConfigSource {
  const exists = Boolean(read.selectedRevision && !read.selectedRevision.removed && read.document);
  const content =
    exists && read.document ? formatConfigDocument(read.document) : (defaultContent ?? '');
  return {
    key: read.key,
    targetGeneration: read.targetGeneration,
    currentRevisionId: read.currentRevisionId,
    selectedRevision: read.selectedRevision,
    document: exists ? read.document : null,
    ...(read.providerKeyBinding ? { providerKeyBinding: read.providerKeyBinding } : {}),
    readSet: read.readSet,
    content,
    exists,
  };
}

type EditorOptions = {
  readonly defaultContent?: string;
  readonly reason?: string;
  readonly allowAbsent?: boolean;
  readonly noticeScope?: SettingsChangeNoticeScope;
  readonly changeSlot?: string;
};

export function useConfigDraft<T>(
  client: CoreClient,
  selectedKey: ConfigEntityKey | null,
  queryKey: QueryKey,
  decode: (content: string, source: ConfigSource) => T,
  encode: (content: string, value: T, source: ConfigSource) => string,
  options?: EditorOptions
) {
  const editor = useConfigFields(
    client,
    selectedKey,
    queryKey,
    (content, source) => ({ value: decode(content, source) }),
    (content, fields, source) => encode(content, fields.value, source),
    { value: 'Setting' },
    options
  );
  return {
    ...editor,
    current: editor.current && { base: editor.current.base, value: editor.current.value.value },
    edit: (value: T) => editor.edit({ value }),
    notice: (preview: (value: T) => ReactNode) => editor.notice((fields) => preview(fields.value)),
  };
}

/** A text document has one field. Structured editors patch their independently reviewed fields. */
export function useConfigFields<T extends object>(
  client: CoreClient,
  selectedKey: ConfigEntityKey | null,
  queryKey: QueryKey,
  decode: (content: string, source: ConfigSource) => T,
  encode: (content: string, value: T, source: ConfigSource) => string,
  labels: Record<keyof T, string>,
  options?: EditorOptions & {
    dependsOn?: (latest: T | undefined) => Partial<Record<keyof T, readonly (keyof T)[]>>;
    display?: (field: keyof T, values: T) => string | undefined;
  }
) {
  const cache = useQueryClient();
  const key = selectedKey;
  const allowAbsent = options?.allowAbsent ?? false;
  const defaultContent = options?.defaultContent;
  const defaultReason = options?.reason ?? 'Update configuration in Web settings';
  const noticeScope = options?.noticeScope ?? 'configuration';
  const select = useCallback(
    (raw: ConfigReadResult): Snapshot<T> => {
      if (!sameConfigKey(raw.key, key)) throw new Error('Configuration source unavailable.');
      const base = configSourceFromRead(raw, defaultContent);
      if (!base.exists && !allowAbsent) {
        throw new Error('Configuration source unavailable.');
      }
      try {
        return { base, value: decode(base.content, base) };
      } catch {
        throw new InvalidConfigSource();
      }
    },
    [allowAbsent, decode, defaultContent, key]
  );

  const read = useQuery({
    queryKey,
    enabled: Boolean(key),
    queryFn: () => client.operations['config.read']({ key: key as ConfigEntityKey }),
    select,
    retry: false,
    gcTime: 0,
  });
  const changes = useSentChanges(client);
  const latest = read.isSuccess ? read.data : null;
  const slot = options?.changeSlot ?? noticeScope;
  const recipient = useRecipient(key ? slot + configKeyId(key) : null);
  let checked: ConfigValidateResult;
  let document: { base: ConfigSource; text: string } | undefined;
  const definition = defineForm<{ key: ConfigEntityKey; queryKey: QueryKey }, T, ConfigSource>()({
    id: 'config.editor',
    operation: 'config.apply',
    identity: (t) => [slot, configKeyId(t.key)],
    things: (t) => [[configKeyId(t.key)]],
    labels,
    dependsOn: options?.dependsOn?.(latest?.value),
    overwrites: true,
    home: () => noticeScope,
    words: 'the setting was saved',
    context: (t) => ({ keys: [t.key], queryKey: t.queryKey }),
    input: (_, v, base, _id, _preview, validate) => {
      const source = base.revision;
      const text = encode(source.content, v, source);
      document = { base: source, text };
      return prepareDocument(
        { key: source.key, source, text, remove: false },
        defaultReason,
        validate,
        (result) => {
          checked = result;
          if (
            !result.valid &&
            result.targetGeneration === source.targetGeneration &&
            !(
              result.nonLockoutOk &&
              result.documentDigest !== null &&
              result.errors.length === 1 &&
              result.errors[0]!.startsWith('Expected revision ')
            )
          )
            throw new InvalidConfigSource();
        }
      );
    },
    answerIsRead: (applied) => Boolean(committedReadSet(applied)),
    install: (cache, { queryKey }, applied) => {
      if (!document) return;
      const { base, text } = document;
      const next = nextCommittedConfigSource(base, applied, text, defaultReason);
      void cache.cancelQueries({ queryKey, exact: true });
      cache.setQueryData<ConfigReadResult>(queryKey, (observed) => {
        if (!observed || observed.currentRevisionId !== base.currentRevisionId || !next.readSet)
          return undefined;
        return {
          ...observed,
          currentRevisionId: applied.revisionId,
          selectedRevision: next.selectedRevision,
          document: tryParseObject(text) ?? observed.document,
          readSet: next.readSet,
        };
      });
    },
    // Switching documents drops the old query. A late save must still read the original key.
    refresh: (cache, t) =>
      fetchProjection(cache, t.queryKey, () => client.operations['config.read']({ key: t.key })),
  });
  const form = key
    ? changes.forms.bind(
        definition,
        { key, queryKey },
        latest ? { values: latest.value, revision: latest.base } : undefined,
        cache
      )
    : undefined;
  const current = form?.base ? { base: form.base.revision, value: form.values } : null;
  const own = form?.state;
  const changeState = form?.by ?? own;
  const changeId = form?.key;
  const headChanged =
    latest &&
    current &&
    (latest.base.currentRevisionId !== current.base.currentRevisionId ||
      latest.base.targetGeneration !== current.base.targetGeneration);
  const dependencyChanged = Boolean(
    !headChanged &&
      current?.base.readSet &&
      latest?.base.readSet &&
      !sameConfigReadSet(current.base.readSet, latest.base.readSet)
  );
  const changed = headChanged || dependencyChanged;
  const removedWhileEditing = Boolean(current?.base.exists && latest && !latest.base.exists);
  const [data, setData] = useState<{
    checked: ConfigValidateResult;
    revisionId: string | null;
    horizons: readonly ConfigFieldHorizon[];
    warnings: readonly ConfigExtensionWarning[];
    applied: ConfigApplyResult | null;
  }>();
  const isSending = changeState?.phase === 'sending' || changeState?.phase === 'checking';

  const [reviewed, setReviewed] = useState<string>();
  const conflict = own?.phase === 'refused' && (own.status === 409 || own.status === 404);
  const effectiveIssue =
    changeState?.phase === 'unknown' || changeState?.phase === 'checking'
      ? 'unknown'
      : form?.phase === 'check' || conflict
        ? reviewed && reviewed === own?.requestId
          ? 'checked'
          : 'changed'
        : null;
  const blocked =
    !current ||
    !latest ||
    !current.base.readSet ||
    read.isFetching ||
    !form?.send ||
    !!effectiveIssue;
  function submit(onSaved: (applied: ConfigApplyResult) => void) {
    if (!form?.send || blocked || !current) return;
    setData(undefined);
    setReviewed(undefined);
    void form.send(undefined, {
      signal: recipient(),
      refused: () => {
        if (checked && !checked.valid)
          setData({
            checked,
            revisionId: null,
            horizons: checked.horizons,
            warnings: checked.warnings,
            applied: null,
          });
      },
      confirmed: (applied) => {
        setData({
          checked,
          revisionId: applied.revisionId,
          horizons: applied.horizons,
          warnings: applied.warnings.length ? applied.warnings : checked.warnings,
          applied,
        });

        onSaved(applied);
      },
    });
  }
  function discard() {
    if (!form || form.locked) return;
    form.discard();
    if (changeId) changes.dismiss(changeId);
    setReviewed(undefined);
    setData(undefined);
  }
  function edit(patch: Partial<T>) {
    if (!form?.editable) return;
    form.edit(patch);
    setData(undefined);
  }
  async function check() {
    const result = await read.refetch();
    if (result.isSuccess) setReviewed(own?.requestId);
  }
  function notice(preview: (value: T) => ReactNode) {
    if (form?.by) return <BlockedBy change={form.by} />;
    if (!effectiveIssue || effectiveIssue === 'unknown') return null;
    const messages: Record<string, string> = {
      config_read_set_conflict:
        'A setting this change depends on was changed meanwhile. Your edits are still here. Review the current setting before trying again.',
      config_read_set_required:
        'This change requires the current reviewed configuration state. Your edits are still here. Review the current setting before trying again.',
      config_dependency_unavailable:
        'A setting this change depends on is no longer available. Your edits are still here. Review the current setting before trying again.',
    };
    const available = latest && (effectiveIssue === 'checked' || changed || removedWhileEditing);
    return (
      <>
        <InlineAlert
          message={
            messages[own?.code ?? ''] ??
            (dependencyChanged
              ? 'A setting this change depends on was changed meanwhile. Your edits are still here.'
              : 'This setting changed. Your edits are still here.')
          }
        />
        {available ? (
          <div className="flex min-w-0 flex-col gap-2">
            <p>Latest revision: {latest.base.currentRevisionId ?? 'Not created yet'}</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
              {preview(latest.value)}
            </pre>
            {form?.differs && (
              <DraftConflictNotice
                form={form}
                label="Review current state"
                {...compareFields(
                  form.written,
                  labels,
                  latest.value,
                  form.values,
                  options?.display
                )}
                onUseNewer={discard}
              />
            )}
            <Button isDisabled={read.isFetching || isSending} onPress={discard}>
              Discard edits and use latest
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            isDisabled={read.isFetching || isSending}
            onPress={() => void check()}
          >
            Review current state
          </Button>
        )}
      </>
    );
  }
  const saveView = {
    data,
    isPending: isSending,
    isError: own?.phase === 'refused' && !conflict && !data,
    error: own,
  };
  return {
    read,
    check,
    current,
    edit,
    submit,
    save: saveView,
    locked: form?.locked ?? true,
    written: form?.written ?? [],
    blocked,
    issue: effectiveIssue,
    changeState,
    resultReadFailed: !!own && !!changes.forms.retryRead(own),
    notice,
    discard,
    invalid: read.error instanceof InvalidConfigSource,
  };
}

function committedReadSet(applied: ConfigApplyResult) {
  return !applied.replayed &&
    applied.readSet &&
    applied.readSet.expectedRevision === applied.revisionId
    ? applied.readSet
    : undefined;
}

export function nextCommittedConfigSource(
  base: ConfigSource,
  applied: ConfigApplyResult,
  submittedText: string,
  defaultReason: string
): ConfigSource {
  const { readSet: _staleReadSet, ...baseWithoutReadSet } = base;
  const readSet = committedReadSet(applied);
  return {
    ...baseWithoutReadSet,
    currentRevisionId: applied.revisionId,
    ...(readSet ? { readSet } : {}),
    selectedRevision: {
      key: applied.key,
      revisionId: applied.revisionId,
      predecessorId: applied.predecessorId,
      documentDigest: applied.documentDigest,
      documentVersion: configDocumentVersion(applied.key.kind),
      schemaVersion: configDocumentVersion(applied.key.kind),
      origin: 'publication',
      removed: applied.removed,
      publishedAt: applied.publishedAt,
      decisionId: applied.decisionId,
      auditEventId: applied.auditEventId,
      reason: defaultReason,
    },
    document: tryParseObject(submittedText) ?? base.document,
    content: submittedText,
    exists: !applied.removed,
  };
}

function tryParseObject(text: string): Record<string, unknown> | null {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  return errors.length === 0 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}
