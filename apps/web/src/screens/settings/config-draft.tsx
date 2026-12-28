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
import { Button, Card, InlineAlert } from '../../primitives';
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
      readonly kind: 'left-unknown';
      readonly label: string;
    };

export const INITIAL_SETTINGS_CHANGE_STATE: SettingsChangeState = { phase: 'editing' };

function refusalRequiresCurrentReview(kind: SettingsChangeRefusalKind): boolean {
  return kind === 'conflict' || kind === 'initial-key-mismatch';
}

function didHeadsMoveOn(
  change: FrozenSettingsChange,
  revisionIds: Readonly<Record<string, string | null>>,
  currentSources: readonly ConfigSource[]
): boolean {
  if (change.kind !== 'config-write') return false;
  return change.entries.some((entry) => {
    const committedRevision = revisionIds[configKeyId(entry.key)];
    const observed = currentSources.find((source) => sameConfigKey(source.key, entry.key));
    return Boolean(
      observed && committedRevision && observed.currentRevisionId !== committedRevision
    );
  });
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
      if (
        state.phase === 'refused' &&
        refusalRequiresCurrentReview(state.refusalKind) &&
        state.reviewedCurrentSources === undefined
      ) {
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
      if (
        refusalRequiresCurrentReview(state.refusalKind) &&
        state.reviewedCurrentSources === undefined
      ) {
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
      (error.code === 'idempotency_key_conflict' || error.code === 'recovery_required')
    ) {
      return {
        refusalKind: 'initial-key-mismatch',
        message:
          'This request was already used with a different API key. The provider may already exist with the first key. Review the current state below.',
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

interface SettingsChangeStoreSnapshot {
  readonly states: ReadonlyMap<string, SettingsChangeState>;
  readonly notices: readonly SettingsChangeNotice[];
  readonly mountedCounts: ReadonlyMap<string, number>;
}

/**
 * Single in-memory lifecycle owner for all Web settings changes within a client session.
 * Outlives individual forms, cards, and list refreshes; drops cleanly on tab reload.
 */
export class SettingsChangeStore {
  private readonly states = new Map<string, SettingsChangeState>();
  private notices: SettingsChangeNotice[] = [];
  private readonly mountedCounts = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private snapshot: SettingsChangeStoreSnapshot = {
    states: new Map(),
    notices: [],
    mountedCounts: new Map(),
  };

  private emit() {
    this.snapshot = {
      states: new Map(this.states),
      notices: [...this.notices],
      mountedCounts: new Map(this.mountedCounts),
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

  getUnmountedUnknownChanges(scope?: SettingsChangeNoticeScope): readonly {
    readonly changeId: string;
    readonly state: Extract<SettingsChangeState, { phase: 'unknown' }>;
  }[] {
    const out: {
      readonly changeId: string;
      readonly state: Extract<SettingsChangeState, { phase: 'unknown' }>;
    }[] = [];
    for (const [changeId, state] of this.states.entries()) {
      if (state.phase !== 'unknown') continue;
      if (scope && state.change.noticeScope !== scope) continue;
      if ((this.mountedCounts.get(changeId) ?? 0) > 0) continue;
      out.push({ changeId, state });
    }
    return out;
  }

  mount(changeId: string): void {
    this.mountedCounts.set(changeId, (this.mountedCounts.get(changeId) ?? 0) + 1);
    this.emit();
  }

  unmount(changeId: string): void {
    const next = Math.max(0, (this.mountedCounts.get(changeId) ?? 0) - 1);
    if (next === 0) this.mountedCounts.delete(changeId);
    else this.mountedCounts.set(changeId, next);
    this.dispatch(changeId, { type: 'UNMOUNT' });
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
    const frozen: FrozenSettingsChange =
      input.kind === 'config-write' ? { ...input, requestId: createConfigRequestId() } : input;
    return this.dispatch(changeId, { type: 'REVIEW', change: frozen, draftFingerprint });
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
      let currentSources: readonly ConfigSource[] | undefined;
      if (replayed || attemptCount > 1) {
        try {
          currentSources = await readConfigSources(client, targetKeysForChange(change));
          movedOnSinceCommit = didHeadsMoveOn(change, revisionIds, currentSources);
        } catch {
          // Best-effort post-commit check; never downgrades a server-confirmed commit.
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
      let reviewedCurrentSources: readonly ConfigSource[] | undefined;
      if (refusalKind === 'initial-key-mismatch') {
        try {
          reviewedCurrentSources = await readConfigSources(client, targetKeysForChange(change));
        } catch {
          // Operator can still click Review current state if the follow-up read failed.
        }
      }
      const nextState = this.dispatch(changeId, {
        type: 'SERVER_REFUSED',
        refusalKind,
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
  useEffect(() => {
    if (!changeId) return;
    store.mount(changeId);
    return () => {
      store.unmount(changeId);
    };
  }, [store, changeId]);
  const state = changeId
    ? (snapshot.states.get(changeId) ?? INITIAL_SETTINGS_CHANGE_STATE)
    : INITIAL_SETTINGS_CHANGE_STATE;
  return { store, state };
}

/**
 * Renders owner-held notices above lists until acknowledged:
 * - Unmounted unknown changes (so card unmount never hides an unsettled change)
 * - Committed removals with external Vault erasure results or unconfirmed replay key deletion
 * - Unknown changes the operator explicitly left unresolved
 */
export function SettingsChangeNotices({
  client,
  scope,
  disconnected = false,
  onCommitted,
}: {
  client: CoreClient;
  scope: SettingsChangeNoticeScope;
  disconnected?: boolean;
  onCommitted?: () => void;
}) {
  const store = getSettingsChangeStore(client);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const notices = snapshot.notices.filter((notice) => notice.scope === scope);
  const unmountedUnknown = store.getUnmountedUnknownChanges(scope);
  if (notices.length === 0 && unmountedUnknown.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      {unmountedUnknown.map(({ changeId, state }) => (
        <Card key={`unknown:${changeId}`} className="flex flex-col gap-2">
          <InlineAlert
            variant="notice"
            message={`Outcome unknown: ${state.change.label}. Repeat the same change to settle it, or leave it unresolved.`}
          />
          <div className="flex flex-wrap gap-2">
            {state.change.kind === 'config-write' && !state.change.requiresInitialKey ? (
              <Button
                variant="secondary"
                size="sm"
                isDisabled={disconnected}
                onPress={() =>
                  void store.repeatUnknown(changeId, client, {
                    onCommitted: () => onCommitted?.(),
                  })
                }
              >
                Try the same change again
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              onPress={() => {
                store.leaveUnknown(changeId);
              }}
            >
              Leave unresolved
            </Button>
          </div>
        </Card>
      ))}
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
  const key = selectedKey ?? held?.base.key ?? null;
  const allowAbsent = options?.allowAbsent ?? false;
  const defaultContent = options?.defaultContent;
  const defaultReason = options?.reason ?? 'Update configuration in Web settings';
  const noticeScope = options?.noticeScope ?? 'configuration';
  const changeId = key ? `draft:${options?.changeSlot ?? noticeScope}:${configKeyId(key)}` : null;
  const { store, state: changeState } = useSettingsChange(client, changeId);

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
  const current = held ?? latest;
  const changed =
    latest &&
    held &&
    (latest.base.currentRevisionId !== held.base.currentRevisionId ||
      latest.base.targetGeneration !== held.base.targetGeneration);
  const removedWhileEditing = Boolean(held?.base.exists && latest && !latest.base.exists);
  if (
    held &&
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
      if (!applied) return;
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
        document: tryParseObject(submittedText) ?? base.document,
        content: submittedText,
        exists: !applied.removed,
      };
      if (committed.movedOnSinceCommit) {
        void cache.invalidateQueries({ queryKey, exact: true });
        setIssue('changed');
      } else {
        void cache.cancelQueries({ queryKey, exact: true });
        cache.setQueryData<ConfigReadResult>(queryKey, (observed) =>
          observed && observed.currentRevisionId === base.currentRevisionId
            ? {
                ...observed,
                currentRevisionId: applied.revisionId,
                selectedRevision: nextBase.selectedRevision,
                document: tryParseObject(submittedText) ?? observed.document,
              }
            : undefined
        );
        setIssue(null);
        setHeld((draft) => ({ base: nextBase, value: draft ? draft.value : submittedValue }));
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
      ctx.checked = checked;
      if (pending.current !== ctx) {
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
      if (result.phase === 'unknown') {
        throw new Error('Could not confirm the save.');
      }
      return {
        checked,
        revisionId: null as string | null,
        horizons: checked.horizons,
        warnings: checked.warnings,
        applied: null as ConfigApplyResult | null,
      };
    },
  });

  const isUnknown = changeState.phase === 'unknown';
  const isSending = save.isPending || changeState.phase === 'sending';
  const isConflictRefused =
    changeState.phase === 'refused' && changeState.refusalKind === 'conflict';
  const effectiveIssue: 'changed' | 'unknown' | 'checked' | null = isUnknown
    ? 'unknown'
    : isConflictRefused && !issue
      ? 'changed'
      : issue;
  const blocked = !current || !latest || read.isFetching || isSending || Boolean(effectiveIssue);

  const lastSavedCallback = useRef<((applied: ConfigApplyResult) => void) | null>(null);

  function submit(onSaved: (applied: ConfigApplyResult) => void) {
    if (!current || blocked || pending.current || !changeId) return;
    lastSavedCallback.current = onSaved;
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

  async function repeatUnknownSave() {
    if (!changeId || changeState.phase !== 'unknown') return;
    const frozen = changeState.change;
    if (frozen.kind !== 'config-write') return;
    const entry = frozen.entries[0]!;
    const result = await store.repeatUnknown(changeId, client);
    if (result.phase === 'committed' && result.applied) {
      const submittedText = entry.text ?? '';
      const submittedValue = decode(submittedText, entry.source);
      applyCommitToDraft(
        result,
        entry.source,
        submittedText,
        submittedValue,
        lastSavedCallback.current ?? (() => {})
      );
      save.reset();
    } else if (result.phase === 'refused') {
      save.reset();
      if (result.refusalKind === 'conflict') {
        setIssue('changed');
        void read.refetch();
      }
    }
  }

  function leaveUnknownSave() {
    if (!changeId || changeState.phase !== 'unknown') return;
    store.leaveUnknown(changeId);
    save.reset();
    void read.refetch();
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
        <div className="flex flex-col gap-2">
          <InlineAlert
            variant="notice"
            message="Could not confirm the save. Try the same change again, or leave it unresolved."
          />
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="secondary"
              isDisabled={isSending}
              onPress={() => void repeatUnknownSave()}
            >
              Try the same change again
            </Button>
            <Button size="sm" variant="secondary" isDisabled={isSending} onPress={leaveUnknownSave}>
              Leave unresolved
            </Button>
          </div>
        </div>
      );
    }
    if (!effectiveIssue) return null;
    const available = latest && (effectiveIssue === 'checked' || changed || removedWhileEditing);
    return (
      <>
        <InlineAlert
          message={
            effectiveIssue === 'checked' && !changed && !removedWhileEditing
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
            <Button isDisabled={read.isFetching || isSending} onPress={discard}>
              Discard edits and use latest
            </Button>
          </div>
        ) : null}
      </>
    );
  }

  const committedFromStore =
    !save.data && changeState.phase === 'committed' && changeState.applied
      ? {
          checked: {
            key: changeState.applied.key,
            valid: true,
            targetGeneration: changeState.change.targetGeneration,
            documentDigest: changeState.applied.documentDigest,
            nonLockoutOk: true,
            errors: [],
            horizons: [...changeState.horizons],
            warnings: [...changeState.warnings],
            unavailableDependents: [],
            widening: false,
          } satisfies ConfigValidateResult,
          revisionId: changeState.applied.revisionId,
          horizons: changeState.horizons,
          warnings: changeState.warnings,
          applied: changeState.applied,
        }
      : undefined;
  const saveView = {
    ...save,
    isPending: isSending,
    data: save.data ?? committedFromStore,
    isError:
      save.isError || (changeState.phase === 'refused' && changeState.refusalKind !== 'conflict'),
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

function tryParseObject(text: string): Record<string, unknown> | null {
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
  return errors.length === 0 && parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}
