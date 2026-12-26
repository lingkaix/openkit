import { ApiCallError, type CoreClient } from '@openkit/core-client';
import type { QueryClient } from '@tanstack/react-query';

export type ChannelInventory = Awaited<ReturnType<CoreClient['operations']['channel.list']>>;
export type ChannelRecord = ChannelInventory['channels'][number];
export type ChannelConnectionRecord = ChannelInventory['connections'][number];
export type ChannelConnectionOwner = ChannelInventory['connectionOwners'][number];
export type ChannelProgramRecord = ChannelInventory['programs'][number];
export type ChannelInsideTarget = ChannelRecord['inside'];
export type ChannelOutsideEnd = NonNullable<ChannelRecord['outside']>;
export type ChannelWorkspaceOption = { readonly id: string; readonly name: string };
export type ChannelListSnapshot = {
  readonly inventory: ChannelInventory;
  readonly startedSeq: number;
};

export type SecretPayload =
  | {
      readonly kind: 'code';
      readonly channelId: string;
      readonly connectionId: string;
      readonly since: string;
      readonly value: string;
    }
  | { readonly kind: 'key'; readonly connectionId: string; readonly value: string };

export type ChannelSecret = SecretPayload & {
  readonly id: string;
  readonly afterSeq: number;
  readonly visible: boolean;
};

export type BasisTarget =
  | { readonly kind: 'add-connection' }
  | { readonly kind: 'edit-connection'; readonly connectionId: string }
  | { readonly kind: 'replace-key'; readonly connectionId: string }
  | { readonly kind: 'declare-account-change'; readonly connectionId: string }
  | { readonly kind: 'remove-connection'; readonly connectionId: string }
  | { readonly kind: 'retry-connection'; readonly connectionId: string }
  | { readonly kind: 'open-channel' }
  | { readonly kind: 'move-channel'; readonly channelId: string }
  | { readonly kind: 'change-inside'; readonly channelId: string }
  | { readonly kind: 'confirm-code'; readonly channelId: string }
  | { readonly kind: 'confirm-incoming'; readonly channelId: string }
  | { readonly kind: 'pause-channel'; readonly channelId: string }
  | { readonly kind: 'resume-channel'; readonly channelId: string }
  | { readonly kind: 'renew-channel'; readonly channelId: string }
  | { readonly kind: 'close-channel'; readonly channelId: string };

export interface DisplayIndex {
  readonly workspaceBadges: ReadonlyMap<string, string>;
  readonly connectionBadges: ReadonlyMap<string, string>;
  readonly channelBadges: ReadonlyMap<string, string>;
}

export interface OutsideValueAnalysis {
  readonly raw: string;
  readonly segments: readonly {
    readonly text: string;
    readonly kind: 'plain' | 'space' | 'non-ascii';
  }[];
  readonly notes: readonly string[];
}

export const channelIdOf = (target: BasisTarget): string | null =>
  'channelId' in target ? target.channelId : null;

export const connectionIdOf = (target: BasisTarget): string | null =>
  'connectionId' in target ? target.connectionId : null;

// Monotonic sequence shared by the page lock and post-result secret confirmation.
let globalSeq = 0;
export const nextSyncSeq = (): number => ++globalSeq;

const settledSeqByClient = new WeakMap<QueryClient, Map<string, number>>();

export function recordOperationSettled(queryClient: QueryClient, scopeKey: string): number {
  const seq = nextSyncSeq();
  let map = settledSeqByClient.get(queryClient);
  if (!map) {
    map = new Map();
    settledSeqByClient.set(queryClient, map);
  }
  const next = Math.max(map.get(scopeKey) ?? 0, seq);
  map.set(scopeKey, next);
  return next;
}

export const latestSettledSeq = (queryClient: QueryClient, scopeKey: string): number =>
  settledSeqByClient.get(queryClient)?.get(scopeKey) ?? 0;

export function secretMatchesInventory(
  secret: ChannelSecret,
  inventory: ChannelInventory
): boolean {
  if (secret.kind === 'code') {
    const ch = inventory.channels.find((item) => item.id === secret.channelId);
    return Boolean(
      ch &&
        ch.connection === secret.connectionId &&
        ch.since === secret.since &&
        ch.state === 'waiting' &&
        ch.outside === null &&
        ch.expiresAt !== null
    );
  }
  return Boolean(inventory.connections.find((c) => c.id === secret.connectionId)?.canManage);
}

/** Reconciles waiting/visible secrets against lists whose read began after the secret arrived. */
export function reconcileSecrets(
  secrets: readonly ChannelSecret[],
  snapshot: ChannelListSnapshot
): readonly ChannelSecret[] {
  let changed = false;
  const next: ChannelSecret[] = [];
  for (const secret of secrets) {
    if (snapshot.startedSeq <= secret.afterSeq) {
      next.push(secret);
    } else if (secretMatchesInventory(secret, snapshot.inventory)) {
      if (!secret.visible) changed = true;
      next.push(secret.visible ? secret : { ...secret, visible: true });
    } else {
      changed = true;
    }
  }
  return changed ? next : secrets;
}

export const normalizeDisplayKey = (value: string): string =>
  value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{White_Space}\p{Cf}\p{Cc}]+/gu, '');

function countDuplicates<T>(
  items: readonly T[],
  idOf: (item: T) => string,
  keyOf: (item: T) => string,
  label: (index: number, total: number) => string
): ReadonlyMap<string, string> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = groups.get(key);
    if (list) list.push(idOf(item));
    else groups.set(key, [idOf(item)]);
  }
  const badges = new Map<string, string>();
  for (const ids of groups.values()) {
    if (ids.length > 1) {
      ids.forEach((id, i) => {
        badges.set(id, label(i + 1, ids.length));
      });
    }
  }
  return badges;
}

export function buildDisplayIndex(
  inventory: ChannelInventory,
  workspaces: readonly ChannelWorkspaceOption[]
): DisplayIndex {
  const workspaceBadges = countDuplicates(
    workspaces,
    (w) => w.id,
    (w) => normalizeDisplayKey(w.name),
    (i, n) => `${i} of ${n} with this name`
  );
  const connectionBadges = countDuplicates(
    inventory.connections,
    (c) => c.id,
    (c) => normalizeDisplayKey(c.name),
    (i, n) => `${i} of ${n} with this name`
  );
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const connById = new Map(inventory.connections.map((c) => [c.id, c]));
  const channelBadges = countDuplicates(
    inventory.channels,
    (ch) => ch.id,
    (ch) => {
      const conn = connById.get(ch.connection);
      const connKey = conn
        ? `${normalizeDisplayKey(conn.name)}|${connectionBadges.get(conn.id) ?? ''}`
        : 'missing';
      const insideKey =
        ch.inside.kind === 'agent'
          ? 'agent'
          : ch.inside.workspaces === null
            ? 'inbox:all'
            : `inbox:${ch.inside.workspaces
                .map((id) => {
                  const ws = wsById.get(id);
                  return ws
                    ? `${normalizeDisplayKey(ws.name)}|${workspaceBadges.get(id) ?? ''}`
                    : 'missing';
                })
                .join('\u001f')}`;
      const outsideKey = ch.outside
        ? `${normalizeDisplayKey(ch.outside.sender)}\u001f${normalizeDisplayKey(ch.outside.place)}`
        : 'none';
      return `${connKey}\u001e${insideKey}\u001e${outsideKey}\u001e${ch.state}`;
    },
    (i, n) => `${i} of ${n} matching channels`
  );
  return { workspaceBadges, connectionBadges, channelBadges };
}

const isHiddenCodePoint = (code: number): boolean =>
  code < 0x20 ||
  (code >= 0x7f && code <= 0x9f) ||
  code === 0x00a0 ||
  code === 0x00ad ||
  code === 0x034f ||
  code === 0x061c ||
  code === 0x1680 ||
  (code >= 0x2000 && code <= 0x200f) ||
  (code >= 0x2028 && code <= 0x202f) ||
  (code >= 0x205f && code <= 0x206f) ||
  code === 0x3000 ||
  code === 0xfeff;

/** Marks leading, trailing, and repeated spaces visibly and spells out anomalies for screen readers. */
export function analyzeOutsideValue(raw: string): OutsideValueAnalysis {
  const chars = Array.from(raw);
  let leading = 0;
  while (leading < chars.length && chars[leading] === ' ') leading += 1;
  let trailing = 0;
  if (leading < chars.length) {
    while (trailing < chars.length && chars[chars.length - 1 - trailing] === ' ') trailing += 1;
  }
  const repeatedRuns: number[] = [];
  const markedSpaces = new Set<number>();
  for (let i = 0; i < leading; i += 1) markedSpaces.add(i);
  for (let i = chars.length - trailing; i < chars.length; i += 1) markedSpaces.add(i);
  for (let i = leading; i < chars.length - trailing; ) {
    if (chars[i] !== ' ') {
      i += 1;
      continue;
    }
    const start = i;
    while (i < chars.length - trailing && chars[i] === ' ') i += 1;
    if (i - start >= 2) {
      repeatedRuns.push(i - start);
      for (let p = start; p < i; p += 1) markedSpaces.add(p);
    }
  }

  const nonAscii: string[] = [];
  const segments: { readonly text: string; readonly kind: 'plain' | 'space' | 'non-ascii' }[] = [];
  chars.forEach((ch, idx) => {
    const code = ch.codePointAt(0) ?? 0;
    let kind: 'plain' | 'space' | 'non-ascii' = 'plain';
    let text = ch;
    if (markedSpaces.has(idx)) {
      kind = 'space';
      text = '␣';
    } else if (code < 0x20 || code > 0x7e) {
      const tag = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
      if (!nonAscii.includes(tag)) nonAscii.push(tag);
      if (isHiddenCodePoint(code)) {
        kind = 'non-ascii';
        text = `[${tag}]`;
      }
    }
    const prev = segments[segments.length - 1];
    if (kind === 'plain' && prev?.kind === 'plain') {
      segments[segments.length - 1] = { kind: 'plain', text: `${prev.text}${text}` };
    } else {
      segments.push({ kind, text });
    }
  });

  const notes: string[] = [];
  if (leading > 0 && leading === chars.length) {
    notes.push(`only ${leading} ${leading === 1 ? 'space' : 'spaces'}`);
  } else {
    if (leading > 0) notes.push(`${leading} leading ${leading === 1 ? 'space' : 'spaces'}`);
    if (trailing > 0) notes.push(`${trailing} trailing ${trailing === 1 ? 'space' : 'spaces'}`);
  }
  if (repeatedRuns.length > 0) {
    notes.push(`repeated spaces (${repeatedRuns.map((n) => `${n} spaces`).join(', ')})`);
  }
  if (nonAscii.length > 0) notes.push(`outside printable ASCII: ${nonAscii.join(', ')}`);
  return { raw, segments, notes };
}

export const programRequiresSetup = (program: ChannelProgramRecord): boolean =>
  program.fields.some((f) => f.required);

export const hasForeignPersonalOwner = (
  inventory: ChannelInventory,
  callerUserId: string
): boolean =>
  inventory.connections.some((c) => c.owner.kind === 'user' && c.owner.id !== callerUserId) ||
  inventory.connectionOwners.some((o) => o.kind === 'user' && o.id !== callerUserId);

export function isConnectionCompatibleForInbox(
  conn: ChannelConnectionRecord,
  inside: Extract<ChannelInsideTarget, { kind: 'inbox' }>
): boolean {
  if (!conn.enabled || !conn.ready || conn.input === null) return false;
  if (conn.owner.kind === 'workspace') {
    return inside.workspaces?.length === 1 && inside.workspaces[0] === conn.owner.id;
  }
  return true;
}

export const formatConnectionDirection = (input: boolean | null): string =>
  input === true ? 'Send and receive' : input === false ? 'Send only' : 'Not connected yet';

export function formatOwnerLabel(
  owner: ChannelConnectionOwner,
  workspaces: readonly ChannelWorkspaceOption[],
  callerUserId: string
): string {
  if (owner.kind === 'server') return 'Server (shared)';
  if (owner.kind === 'user') {
    return owner.id === callerUserId ? 'Personal (only you)' : 'Another person';
  }
  const ws = workspaces.find((item) => item.id === owner.id);
  return ws ? `Workspace: ${ws.name}` : 'Workspace (no longer visible)';
}

export function formatChannelTimestamp(iso: string | null): string {
  if (!iso) return 'Not set';
  const ms = Date.parse(iso);
  return Number.isFinite(ms)
    ? new Date(ms).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : iso;
}

export const isDefiniteRefusal = (error: unknown): boolean =>
  error instanceof ApiCallError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408;

export const formatRefusalMessage = (error: unknown): string =>
  error instanceof ApiCallError && error.message.trim().length > 0
    ? error.message.trim()
    : 'The server could not complete this request. Review your details and try again.';

/**
 * The ONE pure basis function. Returns every fact an action rests on, or `null` if gone/disallowed.
 * Omits `lastRequestAt`, `problem`, and open-channel token expiry, which change on their own.
 */
export function computeBasis(
  target: BasisTarget,
  inventory: ChannelInventory,
  workspaces: readonly ChannelWorkspaceOption[],
  display: DisplayIndex,
  callerUserId: string
): string | null {
  const wsById = new Map(workspaces.map((w) => [w.id, w]));
  const connById = new Map(inventory.connections.map((c) => [c.id, c]));
  const chById = new Map(inventory.channels.map((ch) => [ch.id, ch]));
  const wsFact = (id: string) => ({
    id,
    name: wsById.get(id)?.name ?? null,
    badge: display.workspaceBadges.get(id) ?? null,
  });
  const connFact = (c: ChannelConnectionRecord, withReadiness: boolean) => ({
    id: c.id,
    name: c.name,
    badge: display.connectionBadges.get(c.id) ?? null,
    owner: c.owner,
    ownerWs: c.owner.kind === 'workspace' ? wsFact(c.owner.id) : null,
    program: c.program,
    enabled: c.enabled,
    canManage: c.canManage,
    input: c.input,
    ...(withReadiness ? { ready: c.ready, account: c.account } : {}),
  });
  const chFact = (ch: ChannelRecord) => ({
    id: ch.id,
    since: ch.since,
    state: ch.state,
    connection: ch.connection,
    connectionName: connById.get(ch.connection)?.name ?? null,
    connectionBadge: display.connectionBadges.get(ch.connection) ?? null,
    channelBadge: display.channelBadges.get(ch.id) ?? null,
    inside: ch.inside,
    insideWorkspaces:
      ch.inside.kind === 'inbox' && ch.inside.workspaces ? ch.inside.workspaces.map(wsFact) : null,
    outside: ch.outside,
  });

  if (target.kind === 'add-connection') {
    const programs = inventory.programs.filter((p) => !programRequiresSetup(p));
    if (inventory.connectionOwners.length === 0 || programs.length === 0) return null;
    return JSON.stringify({
      k: target.kind,
      callerUserId,
      owners: inventory.connectionOwners.map((o) => ({
        o,
        ws: o.kind === 'workspace' ? wsFact(o.id) : null,
      })),
      programs: programs.map((p) => ({ id: p.id, name: p.name })),
    });
  }

  if (target.kind === 'open-channel') {
    const ready = inventory.connections.filter((c) => c.enabled && c.ready && c.input !== null);
    if (ready.length === 0) return null;
    return JSON.stringify({
      k: target.kind,
      connections: ready.map((c) => connFact(c, true)),
      workspaces: workspaces.map((w) => wsFact(w.id)),
    });
  }

  const connId = connectionIdOf(target);
  if (connId !== null) {
    const conn = connById.get(connId);
    if (!conn?.canManage || (target.kind === 'replace-key' && conn.program !== 'own')) return null;
    const withAffected =
      target.kind === 'declare-account-change' || target.kind === 'remove-connection';
    return JSON.stringify({
      k: target.kind,
      connection: connFact(conn, false),
      ...(withAffected
        ? { affected: inventory.channels.filter((ch) => ch.connection === conn.id).map(chFact) }
        : {}),
    });
  }

  const chId = channelIdOf(target);
  const ch = chId ? chById.get(chId) : undefined;
  if (!ch) return null;
  if (target.kind === 'close-channel')
    return JSON.stringify({ k: target.kind, channel: chFact(ch) });
  if (ch.inside.kind !== 'inbox') return null;

  const conn = connById.get(ch.connection);
  if (target.kind === 'move-channel') {
    const compatible = inventory.connections.filter((c) =>
      isConnectionCompatibleForInbox(
        c,
        ch.inside as Extract<ChannelInsideTarget, { kind: 'inbox' }>
      )
    );
    return JSON.stringify({
      k: target.kind,
      channel: chFact(ch),
      current: conn ? connFact(conn, true) : null,
      connections: compatible.map((c) => connFact(c, true)),
    });
  }
  if (target.kind === 'change-inside') {
    return JSON.stringify({
      k: target.kind,
      channel: chFact(ch),
      connection: conn ? connFact(conn, false) : null,
      workspaces: workspaces.map((w) => wsFact(w.id)),
    });
  }
  if (target.kind === 'confirm-code') {
    if (ch.state !== 'waiting' || ch.expiresAt === null || conn?.input !== false) return null;
    return JSON.stringify({
      k: target.kind,
      channel: chFact(ch),
      connection: connFact(conn, false),
    });
  }
  if (target.kind === 'confirm-incoming') {
    if (ch.state !== 'waiting' || ch.outside === null || conn?.input === false) return null;
    return JSON.stringify({
      k: target.kind,
      channel: chFact(ch),
      connection: conn ? connFact(conn, false) : null,
    });
  }
  if (
    (target.kind === 'pause-channel' && ch.state !== 'open') ||
    (target.kind === 'resume-channel' && ch.state !== 'paused') ||
    (target.kind === 'renew-channel' && ch.state !== 'open' && ch.state !== 'paused')
  ) {
    return null;
  }
  return JSON.stringify({ k: target.kind, channel: chFact(ch) });
}
