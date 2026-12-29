import { ApiCallError, type CoreClient } from '@openkit/core-client';
import { type QueryKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ParseError, parse as parseJsonc } from 'jsonc-parser';
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Button, Card, InlineAlert, TextField } from '../../primitives';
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

/** Exact equality check for two server-returned configuration read sets (no raw values or secrets). */
export function sameConfigReadSet(
  left: ConfigReadSet | undefined,
  right: ConfigReadSet | undefined
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  if (
    left.expectedRevision !== right.expectedRevision ||
    left.targetGeneration !== right.targetGeneration ||
    left.dependencies.length !== right.dependencies.length
  ) {
    return false;
  }
  for (let i = 0; i < left.dependencies.length; i += 1) {
    const a = left.dependencies[i]!;
    const b = right.dependencies[i]!;
    if (
      a.kind !== b.kind ||
      a.target !== b.target ||
      a.status !== b.status ||
      (a.revisionId ?? undefined) !== (b.revisionId ?? undefined) ||
      (a.digest ?? undefined) !== (b.digest ?? undefined) ||
      (a.detail ?? undefined) !== (b.detail ?? undefined)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Selects the reviewed read set to freeze on a single-entity write without ever substituting a
 * newer read for what the person reviewed. If `config.validate` confirms the current target and
 * dependencies still match `baseReadSet`, its resolved candidate dependencies bind intentional
 * route edits; otherwise the original `baseReadSet` is preserved verbatim so Core refuses drift.
 */
export function selectReviewedWriteReadSet(
  baseReadSet: ConfigReadSet | undefined,
  checked: Pick<ConfigValidateResult, 'currentReadSet' | 'readSet'>
): ConfigReadSet | undefined {
  if (!baseReadSet) return undefined;
  if (
    checked.currentReadSet &&
    checked.readSet &&
    sameConfigReadSet(baseReadSet, checked.currentReadSet)
  ) {
    return {
      expectedRevision: baseReadSet.expectedRevision,
      targetGeneration: baseReadSet.targetGeneration,
      dependencies: checked.readSet.dependencies,
    };
  }
  return baseReadSet;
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

function createConfigRequestId(): string {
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

export interface ReviewedConfigEntry {
  readonly key: ConfigEntityKey;
  readonly expectedRevisionId: string | null;
  readonly expectedReadSet?: ConfigReadSet;
  readonly remove: boolean;
  readonly text: string | null;
  readonly expectedProviderKey?: ConfigProviderKeyBinding;
  readonly source: ConfigSource;
}

interface ReviewedConfigWrite {
  readonly scopeKind: ConfigScopeKind;
  readonly ownerId: string;
  readonly targetGeneration: string;
  readonly entries: readonly ReviewedConfigEntry[];
  readonly reason: string;
}

type ReviewedWriteCommitResult =
  | { readonly kind: 'single'; readonly applied: ConfigApplyResult }
  | { readonly kind: 'bundle'; readonly applied: ConfigBundleApplyResult };

/**
 * Commits an already-reviewed single or bundled configuration write without re-reading heads.
 * Guarantees what is sent matches the exact reviewed targets, revisions, generation, and content.
 */
async function commitReviewedWrite(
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
    const expectedReadSet = entry.remove
      ? undefined
      : (entry.expectedReadSet ?? entry.source.readSet);
    const applied = await client.operations['config.apply']({
      requestId: options?.requestId ?? createConfigRequestId(),
      key: entry.key,
      targetGeneration: write.targetGeneration,
      expectedRevisionId: entry.expectedRevisionId,
      ...(expectedReadSet ? { expectedReadSet } : {}),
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

export type SettingsChangeNoticeScope = 'gateway' | 'configuration';

export type FrozenSettingsChange =
  | {
      readonly kind: 'config-write';
      readonly requestId: string;
      readonly scopeKind: ConfigScopeKind;
      readonly ownerId: string;
      readonly targetGeneration: string;
      readonly entries: readonly ReviewedConfigEntry[];
      readonly reason: string;
      readonly requiresInitialKey: boolean;
      readonly label: string;
      readonly noticeScope: SettingsChangeNoticeScope;
      readonly displayName?: string;
    }
  | {
      readonly kind: 'provider-key-set';
      /** `vault.provider-api-key-set` carries no requestId in schema; unknown cannot be settled by repeat. */
      readonly requestId: null;
      readonly providerId: string;
      readonly expectedSecretRef: string | null;
      readonly priorBinding?: ConfigProviderKeyBinding;
      readonly targetGeneration: string;
      readonly expectedRevisionId: string | null;
      readonly label: string;
      readonly noticeScope: SettingsChangeNoticeScope;
    };

export type SettingsChangeReviewInput =
  | Omit<Extract<FrozenSettingsChange, { kind: 'config-write' }>, 'requestId'>
  | Extract<FrozenSettingsChange, { kind: 'provider-key-set' }>;

export type SettingsChangeRefusalKind =
  | 'conflict'
  | 'initial-key-mismatch'
  | 'initial-key-unverifiable'
  | 'denied'
  | 'reference-removed'
  | 'other';

export type SettingsChangePhase =
  | 'editing'
  | 'reviewed'
  | 'sending'
  | 'unknown'
  | 'committed'
  | 'refused';

export type SettingsChangeState =
  | { readonly phase: 'editing' }
  | {
      readonly phase: 'reviewed';
      readonly change: FrozenSettingsChange;
      readonly draftFingerprint: string;
    }
  | {
      readonly phase: 'sending';
      readonly change: FrozenSettingsChange;
      readonly attemptCount: number;
    }
  | {
      readonly phase: 'unknown';
      readonly change: FrozenSettingsChange;
      readonly attemptCount: number;
      /** Non-secret read observed while unknown; never settles unknown. */
      readonly observedSources?: readonly ConfigSource[];
      /** Reloaded key binding for `vault.provider-api-key-set` (shows before/now versions). */
      readonly reloadedBinding?: ConfigProviderKeyBinding | null;
    }
  | {
      readonly phase: 'committed';
      readonly change: FrozenSettingsChange;
      readonly replayed: boolean;
      readonly revisionIds: Readonly<Record<string, string | null>>;
      readonly horizons: readonly ConfigFieldHorizon[];
      readonly warnings: readonly ConfigExtensionWarning[];
      readonly externalErasure?: ConfigApplyResult['externalErasure'];
      readonly removalReplayUnconfirmedKey: boolean;
      readonly movedOnSinceCommit: boolean;
      readonly currentSources?: readonly ConfigSource[];
      readonly applied?: ConfigApplyResult;
      readonly bundleApplied?: ConfigBundleApplyResult;
    }
  | {
      readonly phase: 'refused';
      readonly change: FrozenSettingsChange;
      readonly refusalKind: SettingsChangeRefusalKind;
      readonly fromRepeat: boolean;
      readonly error: unknown;
      readonly message: string;
      readonly reviewedCurrentSources?: readonly ConfigSource[];
      readonly reviewedCurrentError?: string;
    };

export type SettingsChangeEvent =
  | {
      readonly type: 'REVIEW';
      readonly change: FrozenSettingsChange;
      readonly draftFingerprint: string;
    }
  | { readonly type: 'DRAFT_EDITED'; readonly draftFingerprint: string }
  | { readonly type: 'HEAD_MOVED' }
  | { readonly type: 'CANCEL_REVIEW' }
  | { readonly type: 'SEND_START' }
  | { readonly type: 'REPEAT_SEND_START' }
  | {
      readonly type: 'SERVER_COMMITTED';
      readonly replayed: boolean;
      readonly revisionIds: Readonly<Record<string, string | null>>;
      readonly horizons: readonly ConfigFieldHorizon[];
      readonly warnings: readonly ConfigExtensionWarning[];
      readonly externalErasure?: ConfigApplyResult['externalErasure'];
      readonly removalReplayUnconfirmedKey: boolean;
      readonly movedOnSinceCommit: boolean;
      readonly currentSources?: readonly ConfigSource[];
      readonly applied?: ConfigApplyResult;
      readonly bundleApplied?: ConfigBundleApplyResult;
    }
  | {
      readonly type: 'POST_COMMIT_HEAD_OBSERVED';
      readonly currentSources: readonly ConfigSource[];
    }
  | {
      readonly type: 'SERVER_REFUSED';
      readonly refusalKind: SettingsChangeRefusalKind;
      readonly fromRepeat?: boolean;
      readonly error: unknown;
      readonly message: string;
      readonly reviewedCurrentSources?: readonly ConfigSource[];
    }
  | { readonly type: 'REPLY_LOST' }
  | {
      readonly type: 'READ_OBSERVED_WHILE_UNKNOWN';
      readonly observedSources: readonly ConfigSource[];
      readonly reloadedBinding?: ConfigProviderKeyBinding | null;
    }
  | {
      readonly type: 'CURRENT_STATE_REVIEWED';
      readonly sources: readonly ConfigSource[];
    }
  | {
      readonly type: 'CURRENT_STATE_REVIEW_FAILED';
      readonly error: string;
    }
  | { readonly type: 'ACCEPT_REVIEWED_STATE' }
  | { readonly type: 'LEAVE_UNKNOWN' }
  | { readonly type: 'LIST_REFRESH' }
  | { readonly type: 'LATE_READ' }
  | { readonly type: 'UNMOUNT' };

export interface MovedOnMemberChange {
  readonly key: ConfigEntityKey;
  readonly label: string;
  readonly committedRevisionId: string | null;
  readonly currentRevisionId: string | null;
  readonly currentRemoved: boolean;
}

export type SettingsChangeNotice =
  | {
      readonly id: string;
      readonly changeId: string;
      readonly scope: SettingsChangeNoticeScope;
      readonly kind: 'removal-committed';
      readonly label: string;
      readonly displayName: string;
      readonly revisionId: string | null;
      readonly horizons: readonly ConfigFieldHorizon[];
      readonly warnings: readonly ConfigExtensionWarning[];
      readonly externalErasure?: ConfigApplyResult['externalErasure'];
      readonly removalReplayUnconfirmedKey: boolean;
      readonly movedOnSinceCommit: boolean;
      readonly currentRevisionId?: string | null;
    }
  | {
      readonly id: string;
      readonly changeId: string;
      readonly scope: SettingsChangeNoticeScope;
      readonly kind: 'repeat-committed';
      readonly label: string;
      readonly revisionId: string | null;
      readonly horizons: readonly ConfigFieldHorizon[];
      readonly warnings: readonly ConfigExtensionWarning[];
      readonly movedOnSinceCommit: boolean;
      readonly postCommitHeadVerified: boolean;
      readonly movedOnMembers: readonly MovedOnMemberChange[];
    }
  | {
      readonly id: string;
      readonly changeId: string;
      readonly scope: SettingsChangeNoticeScope;
      readonly kind: 'repeat-refused';
      readonly label: string;
      readonly refusalKind: SettingsChangeRefusalKind;
      readonly message: string;
      readonly currentSummary?: string;
    }
  | {
      readonly id: string;
      readonly changeId: string;
      readonly scope: SettingsChangeNoticeScope;
      readonly kind: 'left-unknown';
      readonly label: string;
    };

export const INITIAL_SETTINGS_CHANGE_STATE: SettingsChangeState = { phase: 'editing' };

function collectMovedOnMembers(
  change: FrozenSettingsChange,
  revisionIds: Readonly<Record<string, string | null>>,
  currentSources: readonly ConfigSource[]
): readonly MovedOnMemberChange[] {
  if (change.kind !== 'config-write') return [];
  const moved: MovedOnMemberChange[] = [];
  for (const entry of change.entries) {
    const committedRevisionId = revisionIds[configKeyId(entry.key)] ?? null;
    const observed = currentSources.find((source) => sameConfigKey(source.key, entry.key));
    if (!observed || !committedRevisionId || observed.currentRevisionId === committedRevisionId) {
      continue;
    }
    moved.push({
      key: entry.key,
      label: configEntityLabel(entry.key),
      committedRevisionId,
      currentRevisionId: observed.currentRevisionId,
      currentRemoved: Boolean(observed.selectedRevision?.removed),
    });
  }
  return moved;
}

function didHeadsMoveOn(
  change: FrozenSettingsChange,
  revisionIds: Readonly<Record<string, string | null>>,
  currentSources: readonly ConfigSource[]
): boolean {
  return collectMovedOnMembers(change, revisionIds, currentSources).length > 0;
}

/**
 * Pure transition table for one Web settings change.
 * Text edits, list refreshes, late reads, and unmounts never end Sending, Unknown, or Refused.
 * Reads never settle Unknown; Unknown ends only by repeating the exact same request or leaving it.
 */
export function transitionSettingsChange(
  state: SettingsChangeState,
  event: SettingsChangeEvent
): SettingsChangeState {
  switch (event.type) {
    case 'LIST_REFRESH':
    case 'LATE_READ':
    case 'UNMOUNT':
      return state;

    case 'REVIEW': {
      if (state.phase === 'sending' || state.phase === 'unknown') return state;
      if (state.phase === 'refused' && state.reviewedCurrentSources === undefined) {
        return state;
      }
      return {
        phase: 'reviewed',
        change: event.change,
        draftFingerprint: event.draftFingerprint,
      };
    }

    case 'DRAFT_EDITED':
      if (state.phase === 'reviewed' && event.draftFingerprint !== state.draftFingerprint) {
        return INITIAL_SETTINGS_CHANGE_STATE;
      }
      return state;

    case 'HEAD_MOVED':
    case 'CANCEL_REVIEW':
      return state.phase === 'reviewed' ? INITIAL_SETTINGS_CHANGE_STATE : state;

    case 'SEND_START':
      if (state.phase !== 'reviewed') return state;
      return {
        phase: 'sending',
        change: state.change,
        attemptCount: 1,
      };

    case 'REPEAT_SEND_START':
      if (state.phase !== 'unknown' || state.change.kind !== 'config-write') return state;
      return {
        phase: 'sending',
        change: state.change,
        attemptCount: state.attemptCount + 1,
      };

    case 'SERVER_COMMITTED':
      if (state.phase !== 'sending') return state;
      return {
        phase: 'committed',
        change: state.change,
        replayed: event.replayed,
        revisionIds: event.revisionIds,
        horizons: event.horizons,
        warnings: event.warnings,
        ...(event.externalErasure ? { externalErasure: event.externalErasure } : {}),
        removalReplayUnconfirmedKey: event.removalReplayUnconfirmedKey,
        movedOnSinceCommit: event.movedOnSinceCommit,
        ...(event.currentSources ? { currentSources: event.currentSources } : {}),
        ...(event.applied ? { applied: event.applied } : {}),
        ...(event.bundleApplied ? { bundleApplied: event.bundleApplied } : {}),
      };

    case 'POST_COMMIT_HEAD_OBSERVED': {
      if (state.phase !== 'committed') return state;
      if (!didHeadsMoveOn(state.change, state.revisionIds, event.currentSources)) {
        return state;
      }
      return {
        ...state,
        movedOnSinceCommit: true,
        currentSources: event.currentSources,
      };
    }

    case 'SERVER_REFUSED':
      if (state.phase !== 'sending') return state;
      return {
        phase: 'refused',
        change: state.change,
        refusalKind: event.refusalKind,
        fromRepeat: event.fromRepeat ?? state.attemptCount > 1,
        error: event.error,
        message: event.message,
        ...(event.reviewedCurrentSources
          ? { reviewedCurrentSources: event.reviewedCurrentSources }
          : {}),
      };

    case 'REPLY_LOST':
      if (state.phase !== 'sending') return state;
      return {
        phase: 'unknown',
        change: state.change,
        attemptCount: state.attemptCount,
      };

    case 'READ_OBSERVED_WHILE_UNKNOWN':
      if (state.phase !== 'unknown') return state;
      return {
        ...state,
        observedSources: event.observedSources,
        ...(event.reloadedBinding !== undefined ? { reloadedBinding: event.reloadedBinding } : {}),
      };

    case 'CURRENT_STATE_REVIEWED':
      if (state.phase !== 'refused') return state;
      return {
        ...state,
        reviewedCurrentSources: event.sources,
        reviewedCurrentError: undefined,
      };

    case 'CURRENT_STATE_REVIEW_FAILED':
      if (state.phase !== 'refused') return state;
      return {
        ...state,
        reviewedCurrentError: event.error,
      };

    case 'ACCEPT_REVIEWED_STATE':
      if (state.phase === 'committed') return INITIAL_SETTINGS_CHANGE_STATE;
      if (state.phase !== 'refused') return state;
      if (state.reviewedCurrentSources === undefined) {
        return state;
      }
      return INITIAL_SETTINGS_CHANGE_STATE;

    case 'LEAVE_UNKNOWN':
      return state.phase === 'unknown' ? INITIAL_SETTINGS_CHANGE_STATE : state;
  }
}

function classifyRefusal(
  change: FrozenSettingsChange,
  error: unknown
): { readonly refusalKind: SettingsChangeRefusalKind; readonly message: string } {
  if (error instanceof ApiCallError) {
    if (error.status === 401 || error.status === 403) {
      return { refusalKind: 'denied', message: error.message };
    }
    if (change.kind === 'provider-key-set') {
      if (error.code === 'provider_api_key_reference_changed') {
        return { refusalKind: 'conflict', message: error.message };
      }
      if (error.code === 'provider_api_key_reference_removed') {
        return { refusalKind: 'reference-removed', message: error.message };
      }
    }
    if (
      change.kind === 'config-write' &&
      change.requiresInitialKey &&
      error.code === 'idempotency_key_conflict'
    ) {
      return {
        refusalKind: 'initial-key-mismatch',
        message:
          'This request was already used with a different API key. The provider may already exist with the first key. Review the current state below.',
      };
    }
    if (
      change.kind === 'config-write' &&
      change.requiresInitialKey &&
      error.code === 'recovery_required'
    ) {
      return {
        refusalKind: 'initial-key-unverifiable',
        message:
          'Could not verify whether this request used the same API key. The provider may already exist. Review the current state below.',
      };
    }
    if (error.code === 'config_read_set_conflict') {
      return {
        refusalKind: 'conflict',
        message:
          'A setting this change depends on was changed meanwhile. Your edits are still here. Review the current setting before trying again.',
      };
    }
    if (error.code === 'config_read_set_required') {
      return {
        refusalKind: 'conflict',
        message:
          'This change requires the current reviewed configuration state. Your edits are still here. Review the current setting before trying again.',
      };
    }
    if (error.code === 'config_dependency_unavailable') {
      return {
        refusalKind: 'conflict',
        message:
          'A setting this change depends on is no longer available. Your edits are still here. Review the current setting before trying again.',
      };
    }
    if (isConfigConflictError(error)) {
      return { refusalKind: 'conflict', message: error.message };
    }
    return { refusalKind: 'other', message: error.message };
  }
  return {
    refusalKind: 'other',
    message: error instanceof Error ? error.message : 'Configuration change was refused.',
  };
}

function targetKeysForChange(change: FrozenSettingsChange): readonly ConfigEntityKey[] {
  if (change.kind === 'provider-key-set') {
    return [serverConfigKey('provider', change.providerId)];
  }
  return change.entries.map((entry) => entry.key);
}

export class UnfinishedSettingsChangeError extends Error {
  readonly existingChangeId: string;
  readonly existingLabel: string;

  constructor(existingChangeId: string, existingLabel: string) {
    super(
      `An unfinished change already exists (${existingLabel}). Use the pending change notice above to try the same change again or leave it unresolved.`
    );
    this.name = 'UnfinishedSettingsChangeError';
    this.existingChangeId = existingChangeId;
    this.existingLabel = existingLabel;
  }
}

function summarizeSources(sources: readonly ConfigSource[]): string {
  return sources
    .map((source) => {
      const label = configEntityLabel(source.key);
      if (source.exists) return `${label}: active at revision ${source.currentRevisionId}`;
      if (source.currentRevisionId) {
        return `${label}: removed at revision ${source.currentRevisionId}`;
      }
      return `${label}: not created`;
    })
    .join('; ');
}

interface SettingsChangeStoreSnapshot {
  readonly states: ReadonlyMap<string, SettingsChangeState>;
  readonly notices: readonly SettingsChangeNotice[];
}

/**
 * Single in-memory lifecycle owner for all Web settings changes within a client session.
 * Outlives individual forms, cards, and list refreshes; drops cleanly on tab reload.
 */
export class SettingsChangeStore {
  private readonly states = new Map<string, SettingsChangeState>();
  private notices: SettingsChangeNotice[] = [];
  private readonly listeners = new Set<() => void>();
  private snapshot: SettingsChangeStoreSnapshot = {
    states: new Map(),
    notices: [],
  };

  private emit() {
    this.snapshot = {
      states: new Map(this.states),
      notices: [...this.notices],
    };
    for (const listener of this.listeners) listener();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): SettingsChangeStoreSnapshot => this.snapshot;

  getState(changeId: string): SettingsChangeState {
    return this.states.get(changeId) ?? INITIAL_SETTINGS_CHANGE_STATE;
  }

  getNotices(scope?: SettingsChangeNoticeScope): readonly SettingsChangeNotice[] {
    return scope ? this.notices.filter((notice) => notice.scope === scope) : this.notices;
  }

  /** Returns every unfinished (unknown or repeating) change in scope regardless of mounted forms. */
  getUnknownChanges(scope?: SettingsChangeNoticeScope): readonly {
    readonly changeId: string;
    readonly state: Extract<SettingsChangeState, { phase: 'unknown' | 'sending' }>;
  }[] {
    const out: {
      readonly changeId: string;
      readonly state: Extract<SettingsChangeState, { phase: 'unknown' | 'sending' }>;
    }[] = [];
    for (const [changeId, state] of this.states.entries()) {
      const unfinished =
        state.phase === 'unknown' || (state.phase === 'sending' && state.attemptCount > 1);
      if (!unfinished) continue;
      if (scope && state.change.noticeScope !== scope) continue;
      out.push({ changeId, state });
    }
    return out;
  }

  /** Returns an unfinished (sending or unknown) change targeting any of `keys`, if one exists. */
  findUnfinishedChangeForKeys(
    keys: readonly ConfigEntityKey[],
    excludeChangeId?: string
  ): { readonly changeId: string; readonly label: string } | null {
    for (const [existingId, state] of this.states.entries()) {
      if (existingId === excludeChangeId) continue;
      if (state.phase !== 'sending' && state.phase !== 'unknown') continue;
      const existingKeys = targetKeysForChange(state.change);
      if (keys.some((key) => existingKeys.some((target) => sameConfigKey(target, key)))) {
        return { changeId: existingId, label: state.change.label };
      }
    }
    return null;
  }

  private clearRepeatNoticesFor(changeId: string): void {
    this.notices = this.notices.filter(
      (notice) =>
        !(
          notice.changeId === changeId &&
          (notice.kind === 'repeat-committed' || notice.kind === 'repeat-refused')
        )
    );
  }

  dispatch(changeId: string, event: SettingsChangeEvent): SettingsChangeState {
    const prev = this.getState(changeId);
    const next = transitionSettingsChange(prev, event);
    if (next.phase === 'editing') this.states.delete(changeId);
    else this.states.set(changeId, next);
    this.emit();
    return next;
  }

  review(
    changeId: string,
    input: SettingsChangeReviewInput,
    draftFingerprint: string
  ): SettingsChangeState {
    const prev = this.getState(changeId);
    if (prev.phase === 'sending' || prev.phase === 'unknown') {
      throw new UnfinishedSettingsChangeError(changeId, prev.change.label);
    }
    const frozen: FrozenSettingsChange =
      input.kind === 'config-write' ? { ...input, requestId: createConfigRequestId() } : input;
    const unfinished = this.findUnfinishedChangeForKeys(targetKeysForChange(frozen));
    if (unfinished) {
      throw new UnfinishedSettingsChangeError(unfinished.changeId, unfinished.label);
    }
    const next = this.dispatch(changeId, { type: 'REVIEW', change: frozen, draftFingerprint });
    if (next.phase === 'reviewed') {
      this.clearRepeatNoticesFor(changeId);
      this.emit();
    }
    return next;
  }

  notifyDraftEdited(changeId: string, draftFingerprint: string): SettingsChangeState {
    return this.dispatch(changeId, { type: 'DRAFT_EDITED', draftFingerprint });
  }

  notifyHeadMoved(changeId: string): SettingsChangeState {
    return this.dispatch(changeId, { type: 'HEAD_MOVED' });
  }

  cancelReview(changeId: string): SettingsChangeState {
    return this.dispatch(changeId, { type: 'CANCEL_REVIEW' });
  }

  acceptReviewedState(changeId: string): SettingsChangeState {
    return this.dispatch(changeId, { type: 'ACCEPT_REVIEWED_STATE' });
  }

  leaveUnknown(
    changeId: string,
    options?: { readonly recordNotice?: boolean }
  ): SettingsChangeState {
    const prev = this.getState(changeId);
    if (prev.phase !== 'unknown') return prev;
    this.clearRepeatNoticesFor(changeId);
    const shouldRecord = options?.recordNotice ?? prev.change.kind === 'config-write';
    if (shouldRecord) {
      this.pushNotice({
        id: `left-unknown:${changeId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
        changeId,
        scope: prev.change.noticeScope,
        kind: 'left-unknown',
        label: prev.change.label,
      });
    }
    return this.dispatch(changeId, { type: 'LEAVE_UNKNOWN' });
  }

  dismissNotice(noticeId: string): void {
    const next = this.notices.filter((notice) => notice.id !== noticeId);
    if (next.length !== this.notices.length) {
      this.notices = next;
      this.emit();
    }
  }

  reportPostCommitHead(changeId: string, currentSources: readonly ConfigSource[]): void {
    const prev = this.getState(changeId);
    if (prev.phase !== 'committed') return;
    this.dispatch(changeId, { type: 'POST_COMMIT_HEAD_OBSERVED', currentSources });
  }

  private pushNotice(notice: SettingsChangeNotice): void {
    this.notices = [...this.notices.filter((item) => item.id !== notice.id), notice];
  }

  async send(
    changeId: string,
    client: CoreClient,
    options?: {
      readonly initialProviderApiKey?: string;
      readonly apiKey?: string;
      readonly onCommitted?: (state: Extract<SettingsChangeState, { phase: 'committed' }>) => void;
      readonly onRefused?: (state: Extract<SettingsChangeState, { phase: 'refused' }>) => void;
    }
  ): Promise<SettingsChangeState> {
    const current = this.getState(changeId);
    if (current.phase === 'reviewed') {
      const unfinished = this.findUnfinishedChangeForKeys(
        targetKeysForChange(current.change),
        changeId
      );
      if (unfinished) {
        throw new UnfinishedSettingsChangeError(unfinished.changeId, unfinished.label);
      }
    }
    const started = this.dispatch(changeId, { type: 'SEND_START' });
    if (started.phase !== 'sending') return started;
    return this.executeChange(changeId, client, started.change, started.attemptCount, options);
  }

  async reviewAndSend(
    changeId: string,
    client: CoreClient,
    input: SettingsChangeReviewInput,
    draftFingerprint: string,
    options?: {
      readonly initialProviderApiKey?: string;
      readonly apiKey?: string;
      readonly onCommitted?: (state: Extract<SettingsChangeState, { phase: 'committed' }>) => void;
      readonly onRefused?: (state: Extract<SettingsChangeState, { phase: 'refused' }>) => void;
    }
  ): Promise<SettingsChangeState> {
    const reviewed = this.review(changeId, input, draftFingerprint);
    if (reviewed.phase !== 'reviewed') return reviewed;
    return this.send(changeId, client, options);
  }

  async repeatUnknown(
    changeId: string,
    client: CoreClient,
    options?: {
      readonly initialProviderApiKey?: string;
      readonly onCommitted?: (state: Extract<SettingsChangeState, { phase: 'committed' }>) => void;
      readonly onRefused?: (state: Extract<SettingsChangeState, { phase: 'refused' }>) => void;
    }
  ): Promise<SettingsChangeState> {
    this.clearRepeatNoticesFor(changeId);
    const started = this.dispatch(changeId, { type: 'REPEAT_SEND_START' });
    if (started.phase !== 'sending') return started;
    return this.executeChange(changeId, client, started.change, started.attemptCount, options);
  }

  /** Reads current head while remaining Unknown (never settles Unknown; used e.g. for key-set version display). */
  async observeUnknownRead(changeId: string, client: CoreClient): Promise<SettingsChangeState> {
    const current = this.getState(changeId);
    if (current.phase !== 'unknown') return current;
    const sources = await readConfigSources(client, targetKeysForChange(current.change));
    const reloadedBinding =
      current.change.kind === 'provider-key-set'
        ? (sources[0]?.providerKeyBinding ?? null)
        : undefined;
    return this.dispatch(changeId, {
      type: 'READ_OBSERVED_WHILE_UNKNOWN',
      observedSources: sources,
      ...(reloadedBinding !== undefined ? { reloadedBinding } : {}),
    });
  }

  async reviewCurrentStateForRefusal(
    changeId: string,
    client: CoreClient
  ): Promise<SettingsChangeState> {
    const current = this.getState(changeId);
    if (current.phase !== 'refused') return current;
    try {
      const sources = await readConfigSources(client, targetKeysForChange(current.change));
      return this.dispatch(changeId, { type: 'CURRENT_STATE_REVIEWED', sources });
    } catch {
      return this.dispatch(changeId, {
        type: 'CURRENT_STATE_REVIEW_FAILED',
        error: 'Could not read the current state. Try reviewing again.',
      });
    }
  }

  private async executeChange(
    changeId: string,
    client: CoreClient,
    change: FrozenSettingsChange,
    attemptCount: number,
    options?: {
      readonly initialProviderApiKey?: string;
      readonly apiKey?: string;
      readonly onCommitted?: (state: Extract<SettingsChangeState, { phase: 'committed' }>) => void;
      readonly onRefused?: (state: Extract<SettingsChangeState, { phase: 'refused' }>) => void;
    }
  ): Promise<SettingsChangeState> {
    try {
      if (change.kind === 'provider-key-set') {
        await client.operations['vault.provider-api-key-set']({
          providerId: change.providerId,
          expectedSecretRef: change.expectedSecretRef,
          apiKey: options?.apiKey ?? '',
        });
        const committed = this.dispatch(changeId, {
          type: 'SERVER_COMMITTED',
          replayed: false,
          revisionIds: {},
          horizons: [],
          warnings: [],
          removalReplayUnconfirmedKey: false,
          movedOnSinceCommit: false,
        });
        if (committed.phase === 'committed') options?.onCommitted?.(committed);
        return committed;
      }

      const committedResult = await commitReviewedWrite(
        client,
        {
          scopeKind: change.scopeKind,
          ownerId: change.ownerId,
          targetGeneration: change.targetGeneration,
          entries: change.entries,
          reason: change.reason,
        },
        {
          requestId: change.requestId,
          ...(options?.initialProviderApiKey
            ? { initialProviderApiKey: options.initialProviderApiKey }
            : {}),
        }
      );

      let replayed = false;
      const revisionIds: Record<string, string | null> = {};
      let horizons: readonly ConfigFieldHorizon[] = [];
      let warnings: readonly ConfigExtensionWarning[] = [];
      let externalErasure: ConfigApplyResult['externalErasure'];
      let applied: ConfigApplyResult | undefined;
      let bundleApplied: ConfigBundleApplyResult | undefined;

      if (committedResult.kind === 'single') {
        applied = committedResult.applied;
        replayed = applied.replayed;
        revisionIds[configKeyId(applied.key)] = applied.revisionId;
        horizons = applied.horizons;
        warnings = applied.warnings;
        externalErasure = applied.externalErasure;
      } else {
        bundleApplied = committedResult.applied;
        replayed = attemptCount > 1;
        for (const item of bundleApplied.results) {
          revisionIds[configKeyId(item.key)] = item.revisionId;
        }
        horizons = bundleApplied.results.flatMap((item) => item.horizons);
        warnings = bundleApplied.results.flatMap((item) => item.warnings);
      }

      const isRemoval = change.entries.length === 1 && change.entries[0]!.remove;
      const removalReplayUnconfirmedKey = Boolean(isRemoval && replayed && !externalErasure);

      // Sequence #12 / Consensus #6: on a repeat or replay, verify whether a newer write moved on.
      let movedOnSinceCommit = false;
      let movedOnMembers: readonly MovedOnMemberChange[] = [];
      let currentSources: readonly ConfigSource[] | undefined;
      if (replayed || attemptCount > 1) {
        try {
          currentSources = await readConfigSources(client, targetKeysForChange(change));
          movedOnMembers = collectMovedOnMembers(change, revisionIds, currentSources);
          movedOnSinceCommit = movedOnMembers.length > 0;
        } catch {
          // Post-commit read failed; currentSources stays undefined so callers know current head is unverified.
        }
      }

      if (isRemoval) {
        const entry = change.entries[0]!;
        const committedRevision = revisionIds[configKeyId(entry.key)] ?? null;
        const currentSource = currentSources?.find((s) => sameConfigKey(s.key, entry.key));
        this.pushNotice({
          id: `removal:${configKeyId(entry.key)}`,
          changeId,
          scope: change.noticeScope,
          kind: 'removal-committed',
          label: change.label,
          displayName: change.displayName ?? entry.key.instanceId,
          revisionId: committedRevision,
          horizons: removalReplayUnconfirmedKey ? [] : horizons,
          warnings: removalReplayUnconfirmedKey ? [] : warnings,
          ...(externalErasure ? { externalErasure } : {}),
          removalReplayUnconfirmedKey,
          movedOnSinceCommit,
          ...(currentSource ? { currentRevisionId: currentSource.currentRevisionId } : {}),
        });
      } else if (attemptCount > 1) {
        const entry = change.entries[0]!;
        const committedRevision = revisionIds[configKeyId(entry.key)] ?? null;
        this.pushNotice({
          id: `repeat-committed:${changeId}`,
          changeId,
          scope: change.noticeScope,
          kind: 'repeat-committed',
          label: change.label,
          revisionId: committedRevision,
          horizons,
          warnings,
          movedOnSinceCommit,
          postCommitHeadVerified: currentSources !== undefined,
          movedOnMembers,
        });
      }

      const nextState = this.dispatch(changeId, {
        type: 'SERVER_COMMITTED',
        replayed,
        revisionIds,
        horizons,
        warnings,
        ...(externalErasure ? { externalErasure } : {}),
        removalReplayUnconfirmedKey,
        movedOnSinceCommit,
        ...(currentSources ? { currentSources } : {}),
        ...(applied ? { applied } : {}),
        ...(bundleApplied ? { bundleApplied } : {}),
      });
      if (nextState.phase === 'committed') options?.onCommitted?.(nextState);
      return nextState;
    } catch (error) {
      if (isConfigUnknownOutcome(error)) {
        return this.dispatch(changeId, { type: 'REPLY_LOST' });
      }
      const { refusalKind, message } = classifyRefusal(change, error);
      const fromRepeat = attemptCount > 1;
      let reviewedCurrentSources: readonly ConfigSource[] | undefined;
      if (refusalKind === 'initial-key-mismatch' || refusalKind === 'initial-key-unverifiable') {
        try {
          reviewedCurrentSources = await readConfigSources(client, targetKeysForChange(change));
        } catch {
          // Operator can still click Review current state if the follow-up read failed.
        }
      }
      if (fromRepeat) {
        // Core checks authority before consulting idempotency receipts, so a denied or refused
        // repeat cannot prove that the earlier write did not commit.
        const safeMessage =
          refusalKind === 'initial-key-mismatch' || refusalKind === 'initial-key-unverifiable'
            ? message
            : refusalKind === 'denied'
              ? 'Access denied when repeating this change. Because permission was checked before the earlier request could be looked up, the original outcome cannot be confirmed. Review the current state.'
              : refusalKind === 'conflict'
                ? 'The repeat was refused because settings changed. The original outcome cannot be confirmed from this refusal alone; review the current state.'
                : 'The repeat was refused by the server, so the original outcome cannot be confirmed. Review the current state.';
        this.pushNotice({
          id: `repeat-refused:${changeId}`,
          changeId,
          scope: change.noticeScope,
          kind: 'repeat-refused',
          label: change.label,
          refusalKind,
          message: safeMessage,
          ...(reviewedCurrentSources
            ? { currentSummary: summarizeSources(reviewedCurrentSources) }
            : {}),
        });
      }
      const nextState = this.dispatch(changeId, {
        type: 'SERVER_REFUSED',
        refusalKind,
        fromRepeat,
        error,
        message,
        ...(reviewedCurrentSources ? { reviewedCurrentSources } : {}),
      });
      if (nextState.phase === 'refused') options?.onRefused?.(nextState);
      return nextState;
    }
  }
}

const storesByClient = new WeakMap<CoreClient, SettingsChangeStore>();

/** Returns the session-scoped `SettingsChangeStore` for this `CoreClient`. */
export function getSettingsChangeStore(client: CoreClient): SettingsChangeStore {
  let store = storesByClient.get(client);
  if (!store) {
    store = new SettingsChangeStore();
    storesByClient.set(client, store);
  }
  return store;
}

/** Subscribes one UI control to its owned change record without altering state on unmount. */
export function useSettingsChange(client: CoreClient, changeId: string | null) {
  const store = getSettingsChangeStore(client);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const state = changeId
    ? (snapshot.states.get(changeId) ?? INITIAL_SETTINGS_CHANGE_STATE)
    : INITIAL_SETTINGS_CHANGE_STATE;
  return { store, state };
}

/**
 * Single place above page content for all unfinished settings changes and owner-held notices:
 * - Every unknown (or repeating) change in scope regardless of what forms are mounted
 * - Committed removals with external Vault erasure results or unconfirmed replay key deletion
 * - Committed or refused repeated changes and explicitly left-unknown notices
 */
export function SettingsChangeNotices({
  client,
  scope,
  disconnected = false,
  onCommitted,
  onProviderReloaded,
}: {
  client: CoreClient;
  scope: SettingsChangeNoticeScope;
  disconnected?: boolean;
  onCommitted?: (committed: Extract<SettingsChangeState, { phase: 'committed' }>) => void;
  onProviderReloaded?: () => void;
}) {
  const store = getSettingsChangeStore(client);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [entryKeys, setEntryKeys] = useState<Record<string, string>>({});
  const [reloadingIds, setReloadingIds] = useState<Record<string, boolean>>({});
  const notices = snapshot.notices.filter((notice) => notice.scope === scope);
  const unfinished = store.getUnknownChanges(scope);
  if (notices.length === 0 && unfinished.length === 0) return null;

  function clearEntryKey(changeId: string) {
    setEntryKeys((current) => {
      if (!(changeId in current)) return current;
      const next = { ...current };
      delete next[changeId];
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-2">
      {unfinished.map(({ changeId, state }) => {
        const isRepeating = state.phase === 'sending';
        if (state.change.kind === 'provider-key-set') {
          const reloadedBinding = state.phase === 'unknown' ? state.reloadedBinding : undefined;
          const priorBinding = state.change.priorBinding;
          const reloading = Boolean(reloadingIds[changeId]);
          return (
            <Card key={`unknown:${changeId}`} className="flex flex-col gap-2">
              {reloadedBinding !== undefined ? (
                <>
                  <InlineAlert
                    variant="notice"
                    message={`Reloaded API key binding (${state.change.label}): ${
                      reloadedBinding ? formatProviderKeyBinding(reloadedBinding) : 'unavailable'
                    }${
                      priorBinding
                        ? ` (was ${formatProviderKeyBinding(priorBinding)} before submission)`
                        : ''
                    }. Key replacement has no request ID and cannot confirm which writer succeeded; you may store the key again on the provider.`}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      onPress={() => store.leaveUnknown(changeId, { recordNotice: false })}
                    >
                      Dismiss
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <InlineAlert
                    variant="notice"
                    message={`Could not confirm whether the API key was saved (${state.change.label}). Key replacement has no request ID and cannot be settled by repeat; reload the provider to inspect the key version before storing the key again.`}
                  />
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="secondary"
                      size="sm"
                      isDisabled={disconnected || reloading}
                      onPress={async () => {
                        setReloadingIds((current) => ({ ...current, [changeId]: true }));
                        try {
                          await store.observeUnknownRead(changeId, client);
                          onProviderReloaded?.();
                        } finally {
                          setReloadingIds((current) => ({ ...current, [changeId]: false }));
                        }
                      }}
                    >
                      Reload provider
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      isDisabled={reloading}
                      onPress={() => store.leaveUnknown(changeId)}
                    >
                      Leave unresolved
                    </Button>
                  </div>
                </>
              )}
            </Card>
          );
        }

        const frozenProviderId =
          state.change.entries.find((entry) => entry.key.kind === 'provider')?.key.instanceId ??
          state.change.label;
        const requiresKey = state.change.requiresInitialKey;
        const typedKey = entryKeys[changeId] ?? '';
        return (
          <Card key={`unknown:${changeId}`} className="flex flex-col gap-2">
            <InlineAlert
              variant="notice"
              message={
                requiresKey
                  ? `Outcome unknown: ${state.change.label}. Re-enter the same API key for ${frozenProviderId} to try the same change again, or leave it unresolved.`
                  : `Outcome unknown: ${state.change.label}. Try the same change again, or leave it unresolved.`
              }
            />
            {requiresKey ? (
              <TextField
                label={`API key for ${frozenProviderId}`}
                type="password"
                autoComplete="off"
                value={typedKey}
                onChange={(value) => setEntryKeys((current) => ({ ...current, [changeId]: value }))}
                isDisabled={disconnected || isRepeating}
                description={`Applies only to the pending creation of provider ${frozenProviderId}; never shared with the form below.`}
              />
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                isDisabled={disconnected || isRepeating || (requiresKey && !typedKey.trim())}
                onPress={() => {
                  const submittedKey = requiresKey ? typedKey.trim() : '';
                  if (requiresKey) clearEntryKey(changeId);
                  void store.repeatUnknown(changeId, client, {
                    ...(requiresKey ? { initialProviderApiKey: submittedKey } : {}),
                    onCommitted: (committed) => onCommitted?.(committed),
                  });
                }}
              >
                Try the same change again
              </Button>
              <Button
                variant="secondary"
                size="sm"
                isDisabled={isRepeating}
                onPress={() => {
                  clearEntryKey(changeId);
                  store.leaveUnknown(changeId);
                }}
              >
                Leave unresolved
              </Button>
            </div>
          </Card>
        );
      })}
      {notices.map((notice) => {
        if (notice.kind === 'left-unknown') {
          return (
            <Card key={notice.id} className="flex flex-wrap items-start justify-between gap-2">
              <InlineAlert
                variant="notice"
                message={`Earlier change (${notice.label}) was left with an unknown outcome. Check the current settings before acting again.`}
              />
              <Button variant="secondary" size="sm" onPress={() => store.dismissNotice(notice.id)}>
                Dismiss
              </Button>
            </Card>
          );
        }
        if (notice.kind === 'repeat-committed') {
          const movedDetails = notice.movedOnMembers
            .map(
              (member) =>
                `${member.label} committed at revision ${member.committedRevisionId ?? 'unknown'} and has since ${member.currentRemoved ? 'been removed' : 'changed'} (current revision ${member.currentRevisionId ?? 'unknown'})`
            )
            .join('; ');
          return (
            <Card key={notice.id} className="flex flex-col gap-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex flex-col gap-1">
                  <p role="status" className="text-xs text-fg-muted">
                    {notice.label} saved
                    {notice.revisionId ? ` · revision ${notice.revisionId}` : ''}.
                  </p>
                  <ActivationNotices horizons={notice.horizons} warnings={notice.warnings} />
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => store.dismissNotice(notice.id)}
                >
                  Dismiss
                </Button>
              </div>
              {notice.movedOnSinceCommit && movedDetails ? (
                <InlineAlert variant="notice" message={`${movedDetails}.`} />
              ) : !notice.postCommitHeadVerified ? (
                <InlineAlert
                  variant="notice"
                  message="This change committed, but the current state could not be verified. Check the current settings."
                />
              ) : null}
            </Card>
          );
        }
        if (notice.kind === 'repeat-refused') {
          return (
            <Card key={notice.id} className="flex flex-col gap-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <InlineAlert variant="notice" message={`${notice.label}: ${notice.message}`} />
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => store.dismissNotice(notice.id)}
                >
                  Dismiss
                </Button>
              </div>
              {notice.currentSummary ? (
                <p className="text-xs text-fg-muted">{notice.currentSummary}</p>
              ) : null}
            </Card>
          );
        }
        const erasure = notice.externalErasure
          ? externalErasureNotice(notice.externalErasure)
          : null;
        return (
          <Card key={notice.id} className="flex flex-col gap-2">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex flex-col gap-1">
                <p role="status" className="text-xs text-fg-muted">
                  Provider removed ({notice.displayName})
                  {notice.revisionId ? ` · revision ${notice.revisionId}` : ''}.
                </p>
                {!notice.removalReplayUnconfirmedKey ? (
                  <ActivationNotices horizons={notice.horizons} warnings={notice.warnings} />
                ) : null}
              </div>
              <Button variant="secondary" size="sm" onPress={() => store.dismissNotice(notice.id)}>
                Dismiss
              </Button>
            </div>
            {notice.removalReplayUnconfirmedKey ? (
              <InlineAlert
                variant="notice"
                message="Provider removed; deletion of the key is not confirmed. Check the Vault."
              />
            ) : erasure?.variant === 'notice' ? (
              <InlineAlert variant="notice" message={erasure.text} />
            ) : erasure ? (
              <p role="status" className="text-xs text-fg-muted">
                {erasure.text}
              </p>
            ) : null}
            {notice.movedOnSinceCommit ? (
              <InlineAlert
                variant="notice"
                message={`This change committed at revision ${notice.revisionId ?? 'unknown'}, and the setting has since changed (current revision ${notice.currentRevisionId ?? 'unknown'}).`}
              />
            ) : null}
          </Card>
        );
      })}
    </div>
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
    ...(read.readSet ? { readSet: read.readSet } : {}),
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

interface BundleMemberDraft {
  readonly key: ConfigEntityKey;
  readonly expectedRevisionId: string | null;
  readonly text: string;
}

/**
 * Commits multiple related standing configuration entities atomically through `config.bundle-apply`.
 * Never chains separate `config.apply` calls or performs client-side repair.
 */
async function applyConfigBundle(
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
    readonly noticeScope?: SettingsChangeNoticeScope;
    readonly changeSlot?: string;
  }
) {
  const cache = useQueryClient();
  const [held, setHeld] = useState<Snapshot<T> | null>(null);
  const activeHeld =
    held && (!selectedKey || sameConfigKey(held.base.key, selectedKey)) ? held : null;
  const key = selectedKey ?? activeHeld?.base.key ?? null;
  const allowAbsent = options?.allowAbsent ?? false;
  const defaultContent = options?.defaultContent;
  const defaultReason = options?.reason ?? 'Update configuration in Web settings';
  const noticeScope = options?.noticeScope ?? 'configuration';
  const changeId = key ? `draft:${options?.changeSlot ?? noticeScope}:${configKeyId(key)}` : null;
  const { store, state: changeState } = useSettingsChange(client, changeId);
  const selectedKeyRef = useRef<ConfigEntityKey | null>(key);
  selectedKeyRef.current = key;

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

  const [issue, setIssue] = useState<'changed' | 'checked' | null>(null);
  const [reviewingRefusal, setReviewingRefusal] = useState(false);
  const pending = useRef<{
    attempt: Snapshot<T>;
    text: string;
    onSaved: (applied: ConfigApplyResult) => void;
    checked?: ConfigValidateResult;
  } | null>(null);
  useEffect(
    () => () => {
      pending.current = null;
    },
    []
  );

  const latest = read.isSuccess ? read.data : null;
  const current = activeHeld ?? latest;
  const dependencyChanged = Boolean(
    latest &&
      activeHeld &&
      activeHeld.base.readSet &&
      latest.base.readSet &&
      !sameConfigReadSet(activeHeld.base.readSet, latest.base.readSet)
  );
  const changed =
    latest &&
    activeHeld &&
    (latest.base.currentRevisionId !== activeHeld.base.currentRevisionId ||
      latest.base.targetGeneration !== activeHeld.base.targetGeneration ||
      dependencyChanged);
  const removedWhileEditing = Boolean(activeHeld?.base.exists && latest && !latest.base.exists);
  if (
    activeHeld &&
    !issue &&
    changeState.phase !== 'unknown' &&
    changeState.phase !== 'sending' &&
    (removedWhileEditing || changed)
  ) {
    setIssue('changed');
  }

  const applyCommitToDraft = useCallback(
    (
      committed: Extract<SettingsChangeState, { phase: 'committed' }>,
      base: ConfigSource,
      submittedText: string,
      submittedValue: T,
      onSaved: (applied: ConfigApplyResult) => void
    ) => {
      const applied = committed.applied;
      if (!applied || !sameConfigKey(selectedKeyRef.current, applied.key)) return;
      const nextBase = nextCommittedConfigSource(base, applied, submittedText, defaultReason);
      if (committed.movedOnSinceCommit) {
        void cache.invalidateQueries({ queryKey, exact: true });
        setIssue('changed');
      } else {
        void cache.cancelQueries({ queryKey, exact: true });
        cache.setQueryData<ConfigReadResult>(queryKey, (observed) => {
          if (!observed || observed.currentRevisionId !== base.currentRevisionId) return undefined;
          const { readSet: _observedReadSet, ...observedWithoutReadSet } = observed;
          return {
            ...observedWithoutReadSet,
            currentRevisionId: applied.revisionId,
            selectedRevision: nextBase.selectedRevision,
            document: tryParseObject(submittedText) ?? observed.document,
            ...(nextBase.readSet ? { readSet: nextBase.readSet } : {}),
          };
        });
        if (base.readSet && !nextBase.readSet) {
          void cache.invalidateQueries({ queryKey, exact: true });
        }
        setIssue(null);
        setHeld((draft) => {
          if (draft && !sameConfigKey(draft.base.key, applied.key)) return draft;
          return { base: nextBase, value: draft ? draft.value : submittedValue };
        });
      }
      onSaved(applied);
    },
    [cache, defaultReason, queryKey]
  );

  const save = useMutation({
    retry: false,
    mutationFn: async () => {
      const ctx = pending.current;
      if (!ctx || !changeId) throw new Error('No submitted draft.');
      const { base, value } = ctx.attempt;
      const text = ctx.text;
      const checked = await client.operations['config.validate']({
        key: base.key,
        expectedRevisionId: base.currentRevisionId,
        text,
        remove: false,
      });
      if (pending.current !== ctx) {
        return {
          checked,
          revisionId: null as string | null,
          horizons: checked.horizons,
          warnings: checked.warnings,
          applied: null as ConfigApplyResult | null,
        };
      }
      ctx.checked = checked;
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
      const expectedReadSet = selectReviewedWriteReadSet(base.readSet, checked);
      const result = await store.reviewAndSend(
        changeId,
        client,
        {
          kind: 'config-write',
          scopeKind: base.key.scopeKind,
          ownerId: base.key.ownerId,
          targetGeneration: base.targetGeneration,
          entries: [
            {
              key: base.key,
              expectedRevisionId: base.currentRevisionId,
              ...(expectedReadSet ? { expectedReadSet } : {}),
              remove: false,
              text,
              source: base,
            },
          ],
          reason: defaultReason,
          requiresInitialKey: false,
          label: configEntityLabel(base.key),
          noticeScope,
        },
        text
      );
      if (result.phase === 'committed' && result.applied) {
        if (pending.current === ctx) {
          applyCommitToDraft(result, base, text, value, ctx.onSaved);
        }
        return {
          checked,
          revisionId: result.applied.revisionId,
          horizons: result.applied.horizons,
          warnings: result.applied.warnings.length ? result.applied.warnings : checked.warnings,
          applied: result.applied,
        };
      }
      if (result.phase === 'refused') {
        if (pending.current === ctx && result.refusalKind === 'conflict') {
          setIssue('changed');
        }
        throw result.error;
      }
      return {
        checked,
        revisionId: null as string | null,
        horizons: [] as readonly ConfigFieldHorizon[],
        warnings: [] as readonly ConfigExtensionWarning[],
        applied: null as ConfigApplyResult | null,
      };
    },
  });

  // If a repeat from SettingsChangeNotices committed this exact unchanged draft and the head did
  // not move on, release the local held snapshot so the refreshed read takes over cleanly.
  useEffect(() => {
    if (
      changeState.phase !== 'committed' ||
      changeState.change.kind !== 'config-write' ||
      changeState.movedOnSinceCommit ||
      !changeState.applied ||
      !activeHeld
    ) {
      return;
    }
    const entry = changeState.change.entries[0];
    if (!entry || !sameConfigKey(activeHeld.base.key, changeState.applied.key)) return;
    if (activeHeld.base.currentRevisionId !== entry.expectedRevisionId) return;
    if (encode(activeHeld.base.content, activeHeld.value, activeHeld.base) !== entry.text) return;
    setHeld(null);
    setIssue(null);
  }, [activeHeld, changeState, encode]);

  const isUnknown = changeState.phase === 'unknown';
  const unfinishedElsewhere =
    key && !isUnknown ? store.findUnfinishedChangeForKeys([key], changeId ?? undefined) : null;
  const isSending = save.isPending || changeState.phase === 'sending';
  const isConflictRefused =
    changeState.phase === 'refused' && changeState.refusalKind === 'conflict';
  const isRefusedNeedingReview =
    changeState.phase === 'refused' && changeState.reviewedCurrentSources === undefined;
  const effectiveIssue: 'changed' | 'unknown' | 'checked' | null =
    isUnknown || unfinishedElsewhere ? 'unknown' : isConflictRefused && !issue ? 'changed' : issue;
  const blocked =
    !current ||
    !latest ||
    read.isFetching ||
    isSending ||
    Boolean(effectiveIssue) ||
    isRefusedNeedingReview;

  function submit(onSaved: (applied: ConfigApplyResult) => void) {
    if (!current || blocked || pending.current || !changeId) return;
    const text = encode(current.base.content, current.value, current.base);
    const ctx = { attempt: { ...current }, text, onSaved };
    pending.current = ctx;
    setHeld(current);
    save.mutate(undefined, {
      onSettled: () => {
        if (pending.current === ctx) pending.current = null;
      },
    });
  }

  function discard() {
    pending.current = null;
    setHeld(null);
    setIssue(null);
    if (changeId) {
      const currentChange = store.getState(changeId);
      if (currentChange.phase === 'refused') {
        if (latest) {
          store.dispatch(changeId, { type: 'CURRENT_STATE_REVIEWED', sources: [latest.base] });
        }
        store.acceptReviewedState(changeId);
      } else if (currentChange.phase === 'committed') {
        store.acceptReviewedState(changeId);
      } else if (currentChange.phase === 'reviewed') {
        store.cancelReview(changeId);
      }
    }
    save.reset();
  }

  function edit(value: T) {
    if (current) setHeld({ base: current.base, value });
    if (pending.current && !pending.current.checked && changeState.phase !== 'sending') {
      pending.current = null;
    }
    if (changeId) {
      if (store.getState(changeId).phase === 'committed') {
        store.acceptReviewedState(changeId);
      }
      store.notifyDraftEdited(changeId, String(value));
    }
    if (!pending.current && !isUnknown) save.reset();
  }

  async function check() {
    const result = await read.refetch();
    if (issue && result.isSuccess && sameConfigKey(result.data.base.key, key)) {
      setIssue((prior) => (prior === issue ? 'checked' : prior));
    }
  }

  async function reviewCurrentState() {
    if (!changeId || reviewingRefusal) return;
    setReviewingRefusal(true);
    try {
      const reviewed = await store.reviewCurrentStateForRefusal(changeId, client);
      const result = await read.refetch();
      const observed =
        reviewed.phase === 'refused'
          ? reviewed.reviewedCurrentSources?.[0]
          : result.isSuccess
            ? result.data.base
            : undefined;
      if (
        observed &&
        activeHeld &&
        (observed.currentRevisionId !== activeHeld.base.currentRevisionId ||
          observed.targetGeneration !== activeHeld.base.targetGeneration ||
          (activeHeld.base.readSet &&
            observed.readSet &&
            !sameConfigReadSet(activeHeld.base.readSet, observed.readSet)))
      ) {
        setIssue('changed');
      }
    } finally {
      setReviewingRefusal(false);
    }
  }

  function notice(preview: (value: T) => ReactNode) {
    if (changeState.phase === 'committed' && changeState.movedOnSinceCommit) {
      const committedRev = key ? changeState.revisionIds[configKeyId(key)] : null;
      const currentRev = changeState.currentSources?.[0]?.currentRevisionId;
      return (
        <div className="flex min-w-0 flex-col gap-2">
          <InlineAlert
            variant="notice"
            message={`Saved at revision ${committedRev ?? 'unknown'}, and the setting has since changed (current revision ${currentRev ?? 'unknown'}).`}
          />
          {latest ? (
            <>
              <p>Latest revision: {latest.base.currentRevisionId ?? 'Not created yet'}</p>
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
                {preview(latest.value)}
              </pre>
              <Button isDisabled={read.isFetching || isSending} onPress={discard}>
                Discard edits and use latest
              </Button>
            </>
          ) : null}
        </div>
      );
    }
    if (effectiveIssue === 'unknown') {
      return (
        <InlineAlert
          variant="notice"
          message={
            unfinishedElsewhere
              ? `An unfinished change already exists (${unfinishedElsewhere.label}). Use the pending change notice above to try the same change again or leave it unresolved.`
              : 'Outcome unknown. Use the pending change notice above to try the same change again or leave it unresolved.'
          }
        />
      );
    }
    if (!effectiveIssue) {
      if (isRefusedNeedingReview) {
        return (
          <div className="flex flex-col gap-2">
            {changeState.fromRepeat ? (
              <InlineAlert
                variant="notice"
                message="The repeated save was refused, so the original outcome cannot be confirmed. Review the current state before trying again."
              />
            ) : null}
            {changeState.reviewedCurrentError ? (
              <InlineAlert message={changeState.reviewedCurrentError} />
            ) : null}
            <div>
              <Button
                size="sm"
                variant="secondary"
                isDisabled={read.isFetching || isSending || reviewingRefusal}
                onPress={() => void reviewCurrentState()}
              >
                Review current state
              </Button>
            </div>
          </div>
        );
      }
      return null;
    }
    const dependencyRefusalMessage =
      changeState.phase === 'refused' &&
      changeState.refusalKind === 'conflict' &&
      changeState.error instanceof ApiCallError &&
      (changeState.error.code === 'config_read_set_conflict' ||
        changeState.error.code === 'config_read_set_required' ||
        changeState.error.code === 'config_dependency_unavailable')
        ? changeState.message
        : null;
    const available = latest && (effectiveIssue === 'checked' || changed || removedWhileEditing);
    return (
      <>
        <InlineAlert
          message={
            dependencyRefusalMessage ??
            (effectiveIssue === 'checked' && !changed && !removedWhileEditing
              ? 'Compare your edits with the current setting.'
              : dependencyChanged
                ? 'A setting this change depends on was changed meanwhile. Your edits are still here.'
                : 'This setting changed. Your edits are still here.')
          }
        />
        {isRefusedNeedingReview && !available ? (
          <div>
            <Button
              size="sm"
              variant="secondary"
              isDisabled={read.isFetching || isSending || reviewingRefusal}
              onPress={() => void reviewCurrentState()}
            >
              Review current state
            </Button>
          </div>
        ) : null}
        {available ? (
          <div className="flex min-w-0 flex-col gap-2">
            <p>Latest revision: {latest.base.currentRevisionId ?? 'Not created yet'}</p>
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words text-sm">
              {preview(latest.value)}
            </pre>
            <Button isDisabled={read.isFetching || isSending} onPress={discard}>
              Discard edits and use latest
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  const saveView = {
    ...save,
    isPending: isSending,
    isError:
      save.isError ||
      (changeState.phase === 'refused' &&
        !changeState.fromRepeat &&
        changeState.refusalKind !== 'conflict'),
    error: changeState.phase === 'refused' ? changeState.error : save.error,
  };

  return {
    read,
    check,
    current,
    edit,
    submit,
    save: saveView,
    blocked,
    issue: effectiveIssue,
    changeState,
    notice,
    discard,
    invalid: read.error instanceof InvalidConfigSource,
  };
}

export function nextCommittedConfigSource(
  base: ConfigSource,
  applied: ConfigApplyResult,
  submittedText: string,
  defaultReason: string
): ConfigSource {
  const { readSet: _staleReadSet, ...baseWithoutReadSet } = base;
  const committedReadSet =
    !applied.replayed && applied.readSet && applied.readSet.expectedRevision === applied.revisionId
      ? applied.readSet
      : undefined;
  return {
    ...baseWithoutReadSet,
    currentRevisionId: applied.revisionId,
    ...(committedReadSet ? { readSet: committedReadSet } : {}),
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
