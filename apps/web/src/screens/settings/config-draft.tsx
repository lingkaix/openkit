import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { type QueryKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { Button, InlineAlert } from '../../primitives';
import { redactSecretShapedText } from './secret-safe';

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

export interface ConfigSource {
  readonly key: ConfigEntityKey;
  readonly targetGeneration: string;
  readonly currentRevisionId: string | null;
  readonly selectedRevision: ConfigRevisionSummary | null;
  readonly document: Record<string, unknown> | null;
  readonly providerKeyBinding?: ConfigProviderKeyBinding;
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

export function userConfigKey(
  userId: string,
  kind: ConfigKindId,
  instanceId = 'default'
): ConfigEntityKey {
  return { scopeKind: 'user', ownerId: userId, kind, instanceId };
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

export function configBundleMemberKey(key: Pick<ConfigEntityKey, 'kind' | 'instanceId'>): string {
  return `${key.kind}/${key.instanceId}`;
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

export function createConfigRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cfg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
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

function canonicalConfigValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalConfigValue(item));
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalConfigValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/** Strict structural equality for config documents (ordered arrays, key-order-independent objects). */
export function canonicalConfigEquals(left: unknown, right: unknown): boolean {
  const a = canonicalConfigValue(left);
  const b = canonicalConfigValue(right);
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => canonicalConfigEquals(item, b[index]))
    );
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const aKeys = Object.keys(a as Record<string, unknown>);
    const bKeys = Object.keys(b as Record<string, unknown>);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (key, index) =>
        key === bKeys[index] &&
        canonicalConfigEquals(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key]
        )
    );
  }
  return false;
}

/** Reads one or more standing configuration sources together before review or inspection. */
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

export interface ReviewedConfigEntry {
  readonly key: ConfigEntityKey;
  readonly expectedRevisionId: string | null;
  readonly remove: boolean;
  readonly text: string | null;
  readonly expectedProviderKey?: ConfigProviderKeyBinding;
  readonly source: ConfigSource;
}

export interface ReviewedConfigWrite {
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly targetGeneration: string;
  readonly entries: readonly ReviewedConfigEntry[];
  readonly reason: string;
}

export type ReviewedWriteCommitResult =
  | { readonly kind: 'single'; readonly applied: ConfigApplyResult }
  | { readonly kind: 'bundle'; readonly applied: ConfigBundleApplyResult };

/**
 * Commits an already-reviewed single or bundled configuration write without re-reading heads.
 * Guarantees what is sent matches the exact reviewed targets, revisions, generation, and content.
 */
export async function commitReviewedWrite(
  client: CoreClient,
  write: ReviewedConfigWrite,
  options?: {
    readonly initialProviderApiKey?: string;
    readonly requestId?: string;
  }
): Promise<ReviewedWriteCommitResult> {
  if (write.entries.length === 0) {
    throw new Error('Reviewed configuration write has no entries.');
  }
  if (write.entries.length === 1) {
    const entry = write.entries[0]!;
    const applied = await client.operations['config.apply']({
      requestId: options?.requestId ?? createConfigRequestId(),
      key: entry.key,
      targetGeneration: write.targetGeneration,
      expectedRevisionId: entry.expectedRevisionId,
      text: entry.remove ? null : entry.text,
      remove: entry.remove,
      reason: write.reason,
      ...(entry.remove && entry.expectedProviderKey
        ? { expectedProviderKey: entry.expectedProviderKey }
        : {}),
      ...(!entry.remove && options?.initialProviderApiKey
        ? { initialProviderApiKey: options.initialProviderApiKey }
        : {}),
    });
    return { kind: 'single', applied };
  }
  const members: BundleMemberDraft[] = write.entries.map((entry) => {
    if (entry.remove || entry.text === null) {
      throw new Error('Bundled configuration writes require non-removal text for every entry.');
    }
    return {
      key: entry.key,
      expectedRevisionId: entry.expectedRevisionId,
      text: entry.text,
    };
  });
  const applied = await applyConfigBundle(client, {
    scopeKind: write.scopeKind,
    ownerId: write.ownerId,
    targetGeneration: write.targetGeneration,
    members,
    reason: write.reason,
    ...(options?.requestId ? { requestId: options.requestId } : {}),
  });
  return { kind: 'bundle', applied };
}

export interface InspectedWriteEntry {
  readonly key: ConfigEntityKey;
  readonly status: 'matches-submitted' | 'unchanged-base' | 'diverged';
  readonly expectedRevisionId: string | null;
  readonly currentRevisionId: string | null;
  readonly submittedDocument: Record<string, unknown> | null;
  readonly currentDocument: Record<string, unknown> | null;
  readonly currentSource: ConfigSource;
}

export interface InspectedWriteResult {
  readonly outcome: 'completed' | 'not-applied' | 'diverged';
  readonly entries: readonly InspectedWriteEntry[];
}

/**
 * Inspects current server state after an unknown write reply. Marks "completed" only when every
 * target changed from its reviewed base and its whole document equals the exact submitted document.
 */
export async function inspectSubmittedWrite(
  client: CoreClient,
  write: ReviewedConfigWrite
): Promise<InspectedWriteResult> {
  const currentSources = await readConfigSources(
    client,
    write.entries.map((entry) => entry.key)
  );
  const entries: InspectedWriteEntry[] = write.entries.map((entry, index) => {
    const currentSource = currentSources[index]!;
    const submittedDocument = !entry.remove && entry.text ? tryParseObject(entry.text) : null;
    if (entry.remove) {
      const removedNow =
        !currentSource.exists && currentSource.currentRevisionId !== entry.expectedRevisionId;
      const unchangedBase =
        currentSource.currentRevisionId === entry.expectedRevisionId &&
        currentSource.targetGeneration === write.targetGeneration;
      return {
        key: entry.key,
        status: removedNow ? 'matches-submitted' : unchangedBase ? 'unchanged-base' : 'diverged',
        expectedRevisionId: entry.expectedRevisionId,
        currentRevisionId: currentSource.currentRevisionId,
        submittedDocument: null,
        currentDocument: currentSource.document,
        currentSource,
      };
    }
    const matchesSubmitted =
      currentSource.exists &&
      currentSource.currentRevisionId !== entry.expectedRevisionId &&
      submittedDocument !== null &&
      currentSource.document !== null &&
      canonicalConfigEquals(submittedDocument, currentSource.document);
    const unchangedBase =
      currentSource.currentRevisionId === entry.expectedRevisionId &&
      currentSource.targetGeneration === write.targetGeneration;
    return {
      key: entry.key,
      status: matchesSubmitted
        ? 'matches-submitted'
        : unchangedBase
          ? 'unchanged-base'
          : 'diverged',
      expectedRevisionId: entry.expectedRevisionId,
      currentRevisionId: currentSource.currentRevisionId,
      submittedDocument,
      currentDocument: currentSource.document,
      currentSource,
    };
  });
  const outcome = entries.every((entry) => entry.status === 'matches-submitted')
    ? 'completed'
    : entries.every((entry) => entry.status === 'unchanged-base')
      ? 'not-applied'
      : 'diverged';
  return { outcome, entries };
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
    content,
    exists,
  };
}

export function isConfigUnknownOutcome(error: unknown): boolean {
  return (
    !(error instanceof ApiCallError) ||
    error.status < 400 ||
    error.status >= 500 ||
    error.status === 408
  );
}

export function isConfigConflictError(error: unknown): boolean {
  return error instanceof ApiCallError && (error.status === 409 || error.status === 404);
}

async function sha256DigestOfUtf8(text: string): Promise<{
  readonly digest: string;
  readonly byteLength: number;
}> {
  const bytes = new TextEncoder().encode(text);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, '0')).join(
    ''
  );
  return { digest: `sha256:${hex}`, byteLength: bytes.byteLength };
}

export interface BundleMemberDraft {
  readonly key: ConfigEntityKey;
  readonly expectedRevisionId: string | null;
  readonly text: string;
}

/**
 * Commits multiple related standing configuration entities atomically through `config.bundle-apply`.
 * Never chains separate `config.apply` calls or performs client-side repair.
 */
export async function applyConfigBundle(
  client: CoreClient,
  input: {
    readonly scopeKind: ConfigScopeKind;
    readonly ownerId: string;
    readonly targetGeneration: string;
    readonly members: readonly BundleMemberDraft[];
    readonly reason: string;
    readonly requestId?: string;
    readonly dryRun?: boolean;
  }
): Promise<ConfigBundleApplyResult> {
  const documents = [];
  const files: Record<string, string> = {};
  const expectedRevisions: Record<string, string | null> = {};
  for (const member of input.members) {
    const { digest, byteLength } = await sha256DigestOfUtf8(member.text);
    const path = `${member.key.kind}/${member.key.instanceId}.json`;
    documents.push({
      kind: member.key.kind,
      instanceId: member.key.instanceId,
      path,
      documentVersion: configDocumentVersion(member.key.kind),
      byteLength,
      digest,
    });
    files[path] = member.text;
    expectedRevisions[configBundleMemberKey(member.key)] = member.expectedRevisionId;
  }
  return client.operations['config.bundle-apply']({
    requestId: input.requestId ?? createConfigRequestId(),
    scopeKind: input.scopeKind,
    ownerId: input.ownerId,
    targetGeneration: input.targetGeneration,
    expectedRevisions,
    manifest: {
      schemaVersion: 1,
      requiredFeatures: [],
      scopeKind: input.scopeKind,
      documents,
    },
    files,
    bindings: {
      credentials: {},
      principals: {},
      resources: {},
    },
    dryRun: input.dryRun ?? false,
    reason: input.reason,
  });
}

/**
 * Single Web draft owner over S2 `config.read`, `config.validate`, and `config.apply`.
 * Preserves edited drafts across refreshes, conflicts, and unknown replies without automatic rebase.
 */
export function useConfigDraft<T>(
  client: CoreClient,
  selectedKey: ConfigEntityKey | null,
  queryKey: QueryKey,
  decode: (content: string, source: ConfigSource) => T,
  encode: (content: string, value: T, source: ConfigSource) => string,
  options?: {
    readonly defaultContent?: string;
    readonly reason?: string;
    readonly allowAbsent?: boolean;
  }
) {
  const cache = useQueryClient();
  const [held, setHeld] = useState<Snapshot<T> | null>(null);
  const key = selectedKey ?? held?.base.key ?? null;
  const allowAbsent = options?.allowAbsent ?? false;
  const defaultContent = options?.defaultContent;
  const defaultReason = options?.reason ?? 'Update configuration in Web settings';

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

  const [issue, setIssue] = useState<'changed' | 'unknown' | 'checked' | null>(null);
  const pending = useRef<Snapshot<T> | null>(null);
  useEffect(
    () => () => {
      pending.current = null;
    },
    []
  );

  const latest = read.isSuccess ? read.data : null;
  const current = held ?? latest;
  const changed =
    latest &&
    held &&
    (latest.base.currentRevisionId !== held.base.currentRevisionId ||
      latest.base.targetGeneration !== held.base.targetGeneration);
  const removedWhileEditing = Boolean(held?.base.exists && latest && !latest.base.exists);
  if (held && !issue && (removedWhileEditing || changed)) setIssue('changed');

  const save = useMutation({
    retry: false,
    mutationFn: async () => {
      const attempt = pending.current;
      if (!attempt) throw new Error('No submitted draft.');
      const { base, value } = attempt;
      const text = encode(base.content, value, base);
      const checked = await client.operations['config.validate']({
        key: base.key,
        expectedRevisionId: base.currentRevisionId,
        text,
        remove: false,
      });
      if (pending.current !== attempt) {
        return {
          checked,
          revisionId: null as string | null,
          horizons: checked.horizons,
          warnings: checked.warnings,
          applied: null as ConfigApplyResult | null,
        };
      }
      if (!checked.valid) {
        const generationChanged = checked.targetGeneration !== base.targetGeneration;
        const staleRevisionOnly =
          checked.documentDigest !== null &&
          checked.nonLockoutOk &&
          checked.errors.length === 1 &&
          checked.errors[0]!.startsWith('Expected revision ');
        if (!generationChanged && !staleRevisionOnly) {
          return {
            checked,
            revisionId: null as string | null,
            horizons: checked.horizons,
            warnings: checked.warnings,
            applied: null as ConfigApplyResult | null,
          };
        }
      }
      try {
        const committed = await commitReviewedWrite(client, {
          scopeKind: base.key.scopeKind,
          ownerId: base.key.ownerId,
          targetGeneration: base.targetGeneration,
          entries: [
            {
              key: base.key,
              expectedRevisionId: base.currentRevisionId,
              remove: false,
              text,
              source: base,
            },
          ],
          reason: defaultReason,
        });
        if (committed.kind !== 'single') throw new Error('Unexpected bundle result.');
        const applied = committed.applied;
        const nextBase: ConfigSource = {
          ...base,
          currentRevisionId: applied.revisionId,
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
          document: tryParseObject(text) ?? base.document,
          content: text,
          exists: !applied.removed,
        };
        attempt.base = nextBase;
        return {
          checked,
          revisionId: applied.revisionId,
          horizons: applied.horizons,
          warnings: applied.warnings.length ? applied.warnings : checked.warnings,
          applied,
        };
      } catch (error) {
        if (attempt === pending.current) {
          if (isConfigUnknownOutcome(error)) {
            setIssue('unknown');
          } else if (isConfigConflictError(error)) {
            setIssue('changed');
          }
        }
        throw error;
      }
    },
  });

  const blocked = !current || !latest || read.isFetching || save.isPending || Boolean(issue);

  function submit(onSaved: (applied: ConfigApplyResult) => void) {
    if (!current || blocked || pending.current) return;
    const attempt = { ...current };
    pending.current = attempt;
    setHeld(current);
    save.mutate(undefined, {
      onSuccess: ({ applied, revisionId }) => {
        if (pending.current !== attempt || !revisionId || !applied) return;
        void cache.cancelQueries({ queryKey, exact: true });
        cache.setQueryData<ConfigReadResult>(queryKey, (observed) =>
          observed && observed.currentRevisionId === current.base.currentRevisionId
            ? {
                ...observed,
                currentRevisionId: applied.revisionId,
                selectedRevision: attempt.base.selectedRevision,
                document: tryParseObject(attempt.base.content) ?? observed.document,
              }
            : undefined
        );
        setIssue(null);
        setHeld((draft) => ({ base: attempt.base, value: draft ? draft.value : attempt.value }));
        onSaved(applied);
      },
      onSettled: () => {
        if (pending.current === attempt) pending.current = null;
      },
    });
  }

  function discard() {
    pending.current = null;
    setHeld(null);
    setIssue(null);
    save.reset();
  }

  function edit(value: T) {
    if (current) setHeld({ base: current.base, value });
    if (!pending.current) save.reset();
  }

  async function check() {
    const result = await read.refetch();
    if (issue && result.isSuccess && sameConfigKey(result.data.base.key, key)) {
      setIssue((prior) => (prior === issue ? 'checked' : prior));
    }
  }

  function notice(preview: (value: T) => ReactNode) {
    if (!issue) return null;
    if (issue === 'unknown') {
      return (
        <>
          <InlineAlert message="Could not confirm the save. Check the current settings before continuing." />
          <Button isDisabled={read.isFetching} onPress={check}>
            Check settings
          </Button>
        </>
      );
    }
    const available = latest && (issue === 'checked' || changed || removedWhileEditing);
    return (
      <>
        <InlineAlert
          message={
            issue === 'checked' && !changed && !removedWhileEditing
              ? 'Compare your edits with the current setting.'
              : 'This setting changed. Your edits are still here.'
          }
        />
        {available ? (
          <div className="flex min-w-0 flex-col gap-2">
            <p>Latest revision: {latest.base.currentRevisionId ?? 'Not created yet'}</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
              {preview(latest.value)}
            </pre>
            <Button isDisabled={read.isFetching || save.isPending} onPress={discard}>
              Discard edits and use latest
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  return {
    read,
    check,
    current,
    edit,
    submit,
    save,
    blocked,
    issue,
    notice,
    discard,
    invalid: read.error instanceof InvalidConfigSource,
  };
}

function tryParseObject(text: string): Record<string, unknown> | null {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  return errors.length === 0 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}
