import type { HumanAttentionSource } from '@openkit/app-api-schemas';
import { threadPath } from '../data';
import { fillCopy } from './copy';
import { timelineNotices } from './notices';

/**
 * Fields the timeline spec asks the Web to open that the current reads do not provide.
 * The resolver renders the documented fallback and does not invent the anchor.
 */
export const RESOLVE_READ_GAPS = [
  'No connection read lists one connection by connectionRef. Shared MCP selects a server id and Vault lists credential references, so the reference stays text.',
  'Attention rows do not say whether the viewer sent the latest message.',
] as const;

export type ConversationActivity = 'chat' | 'task' | 'goal' | 'unknown';

/** One thread the navigation read says this viewer can open. */
export interface ThreadFact {
  activity: ConversationActivity;
  name: string | null;
}

/** Exact version fact from artifact.version-read. Available false never falls back to another version. */
export interface VersionFact {
  available: boolean;
}

/**
 * Facts the caller already read.
 * Omit `threads` to skip audience denial. A provided map is the audience set:
 * a missing id cannot be opened.
 */
export interface ResolveFacts {
  threads?: ReadonlyMap<string, ThreadFact>;
  versions?: ReadonlyMap<string, VersionFact>;
}

export type ObjectRef =
  | {
      kind: 'thread';
      workspaceId: string;
      threadId: string;
      turnId?: string;
      itemId?: string;
      /** Opens the raising Item through thread.timeline, including outside the loaded window. */
      request?:
        | { kind: 'approval-request'; approvalRequestId: string }
        | { kind: 'user-input-request'; userInputRequestId: string };
    }
  | { kind: 'artifact'; workspaceId: string; artifactId: string; version: number }
  | {
      kind: 'audit';
      workspaceId: string;
      scope: { turnId: string } | { capabilityCallId: string } | { itemId: string };
    }
  | {
      kind: 'attention';
      workspaceId: string;
      rowId: string;
      source: HumanAttentionSource;
      threadId?: string;
      turnId?: string;
      itemId?: string;
    }
  | { kind: 'knowledge'; workspaceId: string; pageId: string; revision?: string }
  | { kind: 'material'; workspaceId: string; threadId: string; materialId: string }
  | { kind: 'connection'; workspaceId: string; connectionRef: string }
  | { kind: 'gateway'; logicalModelId?: string }
  | { kind: 'environment'; workspaceId: string; threadId: string; turnId: string }
  | { kind: 'decision'; workspaceId: string; decisionId: string }
  | { kind: 'goal-card'; workspaceId: string; threadId: string; cardId: string };

export interface ResolvedLink {
  path: string;
  search: string;
  focus: string | null;
  notice: string | null;
}

export interface ResolvedFallback {
  path: string;
  search: string;
  label: string;
}

export interface ResolvedUnavailable {
  unavailable: string;
  fallback?: ResolvedFallback;
}

export type Resolved = ResolvedLink | ResolvedUnavailable;

/** One row of the resolver table. */
type Resolver = (ref: ObjectRef, facts: ResolveFacts) => Resolved;

export function isUnavailable(result: Resolved): result is ResolvedUnavailable {
  return 'unavailable' in result;
}

/** Location for a resolved link. An unavailable ref without a fallback is not a link. */
export function hrefOf(result: Resolved): string | null {
  if (isUnavailable(result)) {
    if (!result.fallback) return null;
    return joinSearch(result.fallback.path, result.fallback.search);
  }
  return joinSearch(result.path, result.search);
}

/**
 * Title for a resolved source.
 * Audience denial returns null so the caller cannot show the hidden name.
 */
export function referenceTitle(result: Resolved, title: string | null | undefined): string | null {
  if (isUnavailable(result) && result.unavailable === timelineNotices.sourceNotAvailable)
    return null;
  const trimmed = title?.trim();
  return trimmed ? trimmed : null;
}

export function versionFactKey(artifactId: string, version: number): string {
  return `${artifactId}:${version}`;
}

/** Attention row as an ObjectRef. The row's own source chooses the surface. */
export function attentionRefFromRow(row: {
  id: string;
  workspaceId: string;
  threadId?: string;
  turnId?: string;
  itemId?: string;
  source: HumanAttentionSource;
}): ObjectRef {
  return {
    kind: 'attention',
    workspaceId: row.workspaceId,
    rowId: row.id,
    source: row.source,
    threadId: row.threadId,
    turnId: row.turnId,
    itemId: row.itemId,
  };
}

function joinSearch(path: string, search: string): string {
  return search ? `${path}?${search}` : path;
}

/**
 * Builds the exact Thread route for one Item anchor through the timeline object-link owner.
 *
 * @param workspaceId Workspace that owns the Thread.
 * @param threadId Thread containing the Item.
 * @param itemId Exact Item to open.
 * @returns Thread route carrying the Item anchor query.
 */
export function threadItemHref(workspaceId: string, threadId: string, itemId: string): string {
  return joinSearch(threadPath(workspaceId, threadId), threadSearch(undefined, itemId, undefined));
}

function denyThread(facts: ResolveFacts, threadId: string): ResolvedUnavailable | null {
  if (!facts.threads) return null;
  if (facts.threads.has(threadId)) return null;
  return { unavailable: timelineNotices.sourceNotAvailable };
}

/**
 * Run anchor. `turn` is the spec name. `turnId` keeps the shipped window anchor working.
 * A request id is the strict timeline anchor. It is not searched for in the loaded window.
 */
function threadSearch(
  turnId: string | undefined,
  itemId: string | undefined,
  request:
    | { kind: 'approval-request'; approvalRequestId: string }
    | { kind: 'user-input-request'; userInputRequestId: string }
    | undefined
): string {
  const params = new URLSearchParams();
  if (request?.kind === 'approval-request') {
    params.set('approvalRequest', request.approvalRequestId);
    return params.toString();
  }
  if (request?.kind === 'user-input-request') {
    params.set('userInputRequest', request.userInputRequestId);
    return params.toString();
  }
  if (turnId) {
    params.set('turn', turnId);
    params.set('turnId', turnId);
  }
  if (itemId) params.set('item', itemId);
  return params.toString();
}

function artifactSearch(workspaceId: string, artifactId: string, version: number | null): string {
  const params = new URLSearchParams();
  params.set('workspaceId', workspaceId);
  params.set('artifact', artifactId);
  if (version !== null) params.set('version', String(version));
  return params.toString();
}

function threadNotice(itemId: string | undefined, requestId: string | undefined): string | null {
  if (itemId || !requestId) return null;
  return timelineNotices.opensRunNotRequest;
}

function resolveThread(ref: Extract<ObjectRef, { kind: 'thread' }>, facts: ResolveFacts): Resolved {
  const denied = denyThread(facts, ref.threadId);
  if (denied) return denied;
  return {
    path: threadPath(ref.workspaceId, ref.threadId),
    search: threadSearch(ref.turnId, ref.itemId, ref.request),
    focus: ref.request ? null : (ref.itemId ?? ref.turnId ?? null),
    notice: ref.request ? null : threadNotice(ref.itemId, undefined),
  };
}

function resolveArtifact(
  ref: Extract<ObjectRef, { kind: 'artifact' }>,
  facts: ResolveFacts
): Resolved {
  const fact = facts.versions?.get(versionFactKey(ref.artifactId, ref.version));
  if (fact?.available !== true) {
    return {
      unavailable: fillCopy(timelineNotices.versionUnavailable, { version: ref.version }),
      fallback: {
        path: '/artifacts',
        search: artifactSearch(ref.workspaceId, ref.artifactId, null),
        label: timelineNotices.openVersionList,
      },
    };
  }
  return {
    path: '/artifacts',
    search: artifactSearch(ref.workspaceId, ref.artifactId, ref.version),
    focus: `version-${ref.version}`,
    notice: null,
  };
}

type AuditScope = Extract<ObjectRef, { kind: 'audit' }>['scope'];

/** Usage & audit filtered by one server selector. The page continues that same read. */
export function auditUsageHref(scope: AuditScope): string {
  const params = new URLSearchParams();
  if ('turnId' in scope && scope.turnId.length > 0) params.set('turnId', scope.turnId);
  else if ('capabilityCallId' in scope && scope.capabilityCallId.length > 0) {
    params.set('capabilityCallId', scope.capabilityCallId);
  } else if ('itemId' in scope && scope.itemId.length > 0) params.set('itemId', scope.itemId);
  const search = params.toString();
  return search.length > 0 ? `/workspace/usage?${search}` : '/workspace/usage';
}

function resolveAudit(ref: Extract<ObjectRef, { kind: 'audit' }>): Resolved {
  const href = auditUsageHref(ref.scope);
  const query = href.indexOf('?');
  return {
    path: query === -1 ? href : href.slice(0, query),
    search: query === -1 ? '' : href.slice(query + 1),
    focus: null,
    notice: null,
  };
}

function sourceThread(source: HumanAttentionSource): { threadId?: string; turnId?: string } {
  if ('threadId' in source && typeof source.threadId === 'string') {
    const turnId =
      'turnId' in source && typeof source.turnId === 'string' ? source.turnId : undefined;
    return { threadId: source.threadId, turnId };
  }
  return {};
}

function resolveAttention(
  ref: Extract<ObjectRef, { kind: 'attention' }>,
  facts: ResolveFacts
): Resolved {
  const source = ref.source;
  if (source.type === 'workspace_recovery') {
    const recordId = source.reconciliationRecordId;
    const params = new URLSearchParams();
    params.set('workspace', source.workspaceId);
    if (typeof recordId === 'string' && recordId.length > 0) {
      params.set('recovery', recordId);
      return {
        path: '/workspace-changes',
        search: params.toString(),
        focus: `recovery-${recordId}`,
        notice: null,
      };
    }
    return {
      path: '/workspace-changes',
      search: params.toString(),
      focus: null,
      notice: timelineNotices.opensWorkspaceChanges,
    };
  }
  if (source.type === 'workspace_review') {
    const params = new URLSearchParams();
    params.set('workspace', source.workspaceId);
    return {
      path: '/workspace-changes',
      search: params.toString(),
      focus: null,
      notice: timelineNotices.opensWorkspaceChanges,
    };
  }
  if (source.type === 'artifact_review') {
    const denied = denyThread(facts, source.threadId);
    if (denied) return denied;
    const versionFact = facts.versions?.get(
      versionFactKey(source.artifactId, source.artifactVersion)
    );
    const params = new URLSearchParams();
    params.set('review', source.reviewId);
    params.set('version', String(source.artifactVersion));
    return {
      path: `${threadPath(source.workspaceId, source.threadId)}/artifacts/${encodeURIComponent(source.artifactId)}`,
      search: params.toString(),
      focus: `review-${source.reviewId}`,
      notice:
        versionFact && versionFact.available === false
          ? fillCopy(timelineNotices.versionUnavailable, { version: source.artifactVersion })
          : null,
    };
  }
  if (source.type === 'knowledge') {
    const scope = source.ownerScope as
      | { readonly kind?: unknown; readonly workspaceId?: unknown; readonly userId?: unknown }
      | undefined;
    if (scope?.kind === 'workspace' && scope.workspaceId === source.workspaceId) {
      return {
        path: '/knowledge',
        search: '',
        focus: null,
        notice: timelineNotices.opensKnowledge,
      };
    }
    if (
      (scope?.kind === 'user' && typeof scope.userId === 'string' && scope.userId.length > 0) ||
      scope?.kind === 'server'
    ) {
      return {
        path: '/',
        search: '',
        focus: null,
        notice: null,
      };
    }
    return { unavailable: timelineNotices.noDestination };
  }
  if (source.type === 'agent_readiness') {
    return { path: '/agents', search: '', focus: null, notice: null };
  }
  const fromSource = sourceThread(source);
  const threadId = ref.threadId ?? fromSource.threadId;
  const turnId = ref.turnId ?? fromSource.turnId;
  if (!threadId) return { unavailable: timelineNotices.noDestination };
  const itemId =
    ref.itemId ??
    ('itemId' in source && typeof source.itemId === 'string' ? source.itemId : undefined);
  return resolveThread(
    {
      kind: 'thread',
      workspaceId: ref.workspaceId,
      threadId,
      turnId,
      itemId: source.type === 'approval' ? undefined : itemId,
      request:
        source.type === 'approval'
          ? { kind: 'approval-request', approvalRequestId: source.approvalRequestId }
          : undefined,
    },
    facts
  );
}

function resolveKnowledge(ref: Extract<ObjectRef, { kind: 'knowledge' }>): Resolved {
  if (!ref.revision) {
    return {
      path: '/knowledge',
      search: '',
      focus: null,
      notice: timelineNotices.opensKnowledge,
    };
  }
  const params = new URLSearchParams();
  params.set('workspace', ref.workspaceId);
  params.set('revision', ref.revision);
  return {
    path: '/knowledge',
    search: params.toString(),
    focus: null,
    notice: null,
  };
}

function resolveMaterial(
  ref: Extract<ObjectRef, { kind: 'material' }>,
  facts: ResolveFacts
): Resolved {
  const denied = denyThread(facts, ref.threadId);
  if (denied) return denied;
  return {
    path: `/materials/${encodeURIComponent(ref.workspaceId)}/${encodeURIComponent(ref.threadId)}/${encodeURIComponent(ref.materialId)}`,
    search: '',
    focus: ref.materialId,
    notice: null,
  };
}

function resolveConnection(): Resolved {
  return { unavailable: timelineNotices.connectionUnavailable };
}

function resolveGateway(ref: Extract<ObjectRef, { kind: 'gateway' }>): Resolved {
  if (!ref.logicalModelId) {
    return { path: '/settings/gateway', search: '', focus: null, notice: null };
  }
  const params = new URLSearchParams();
  params.set('model', ref.logicalModelId);
  return {
    path: '/settings/gateway',
    search: params.toString(),
    focus: `gateway-model-${ref.logicalModelId}`,
    notice: null,
  };
}

function resolveEnvironment(
  ref: Extract<ObjectRef, { kind: 'environment' }>,
  facts: ResolveFacts
): Resolved {
  const denied = denyThread(facts, ref.threadId);
  if (denied) return denied;
  return {
    path: `${threadPath(ref.workspaceId, ref.threadId)}/runs/${encodeURIComponent(ref.turnId)}/environment`,
    search: '',
    focus: null,
    notice: null,
  };
}

function resolveGoalCard(
  ref: Extract<ObjectRef, { kind: 'goal-card' }>,
  facts: ResolveFacts
): Resolved {
  const denied = denyThread(facts, ref.threadId);
  if (denied) return denied;
  const params = new URLSearchParams();
  params.set('card', ref.cardId);
  return {
    path: threadPath(ref.workspaceId, ref.threadId),
    search: params.toString(),
    focus: `goal-card-${ref.cardId}`,
    notice: null,
  };
}

/** Kind table. Each ObjectRef kind has one resolver and no second lookup. */
const RESOLVERS: Record<ObjectRef['kind'], Resolver> = {
  thread: (ref, facts) => (ref.kind === 'thread' ? resolveThread(ref, facts) : unreachable()),
  artifact: (ref, facts) => (ref.kind === 'artifact' ? resolveArtifact(ref, facts) : unreachable()),
  audit: (ref) => (ref.kind === 'audit' ? resolveAudit(ref) : unreachable()),
  attention: (ref, facts) =>
    ref.kind === 'attention' ? resolveAttention(ref, facts) : unreachable(),
  knowledge: (ref) => (ref.kind === 'knowledge' ? resolveKnowledge(ref) : unreachable()),
  material: (ref, facts) => (ref.kind === 'material' ? resolveMaterial(ref, facts) : unreachable()),
  connection: () => resolveConnection(),
  gateway: (ref) => (ref.kind === 'gateway' ? resolveGateway(ref) : unreachable()),
  environment: (ref, facts) =>
    ref.kind === 'environment' ? resolveEnvironment(ref, facts) : unreachable(),
  decision: (ref) =>
    ref.kind === 'decision'
      ? {
          path: `/w/${encodeURIComponent(ref.workspaceId)}/decisions/${encodeURIComponent(ref.decisionId)}`,
          search: '',
          focus: null,
          notice: null,
        }
      : unreachable(),
  'goal-card': (ref, facts) =>
    ref.kind === 'goal-card' ? resolveGoalCard(ref, facts) : unreachable(),
};

function unreachable(): Resolved {
  return { unavailable: timelineNotices.noDestination };
}

/** Resolve one object reference. Audience denial carries no title and no path. */
export function resolve(ref: ObjectRef, facts: ResolveFacts = {}): Resolved {
  return RESOLVERS[ref.kind](ref, facts);
}
