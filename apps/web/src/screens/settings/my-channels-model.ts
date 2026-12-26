import { ApiCallError, type CoreClient } from '@openkit/core-client';
import type { StatusTone } from '../../primitives';
import { redactSecretShapedText } from './secret-safe';

/** Full payload returned by `channel.list`. */
export type ChannelInventory = Awaited<ReturnType<CoreClient['operations']['channel.list']>>;
/** One Channel belonging to the signed-in person. */
export type ChannelRecord = ChannelInventory['channels'][number];
/** One connection visible to the signed-in person. */
export type ChannelConnectionRecord = ChannelInventory['connections'][number];
/** One connection program descriptor returned by `channel.list`. */
export type ChannelProgramRecord = ChannelInventory['programs'][number];
/** Inside target union for `channel.open` and `channel.update`. */
export type ChannelInsideTarget = ChannelRecord['inside'];
/** Outside end address returned after confirmation or live challenge receipt. */
export type ChannelOutsideEnd = NonNullable<ChannelRecord['outside']>;
/** Connection owner union. */
export type ChannelConnectionOwner = ChannelConnectionRecord['owner'];

/** Authorized Workspace summary projected for selectors and labels. */
export interface ChannelWorkspaceOption {
  readonly id: string;
  readonly name: string;
}

/** One-time secret bound to its owning Channel or connection and cleared when that owner ends. */
export type ChannelOneTimeSecret =
  | {
      readonly kind: 'connection-key';
      readonly connectionId: string;
      readonly connectionName: string;
      readonly value: string;
      readonly issuedAfterListSeq: number;
    }
  | {
      readonly kind: 'channel-code';
      readonly channelId: string;
      readonly connectionId: string;
      readonly connectionName: string;
      readonly channelSince: string;
      readonly value: string;
      readonly issuedAfterListSeq: number;
    };

/** Page-scoped unresolved outcome that blocks duplicate non-idempotent submits until a fresh list succeeds. */
export type PendingOutcomeCheckKind =
  | 'add-connection'
  | 'open-channel'
  | 'change-outside'
  | 'rotate-key';

export interface PendingOutcomeCheck {
  readonly kind: PendingOutcomeCheckKind;
  readonly targetId: string | null;
  readonly message: string;
}

/** Safe display projection for a Channel's outside end. */
export type OutsideEndDisplay =
  | { readonly kind: 'none' }
  | { readonly kind: 'destination'; readonly destination: string }
  | {
      readonly kind: 'pair';
      readonly sender: string;
      readonly place: string;
      readonly identifiable: boolean;
      readonly unidentifiableReason: 'redacted' | 'whitespace' | null;
    };

/** Plain-language status projection for a Channel or connection. */
export interface PlainStatusDescription {
  readonly tone: StatusTone;
  readonly label: string;
  readonly guidance: string;
}

/** Thirty-day window in which a Channel expiry notice is shown. */
const EXPIRY_SOON_MS = 30 * 24 * 60 * 60 * 1000;

/** Compact trailing disambiguator used when display labels collide. */
export function shortIdentifier(id: string, length = 6): string {
  const trimmed = id.trim();
  return trimmed.length <= length ? trimmed : trimmed.slice(-length);
}

/** Formats an ISO timestamp for calm human reading. */
export function formatChannelTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function findCollidingLabelIds<T>(
  items: readonly T[],
  getId: (item: T) => string,
  labels: ReadonlyMap<string, string>
): Set<string> {
  const groups = new Map<string, string[]>();
  for (const item of items) {
    const id = getId(item);
    const norm = (labels.get(id) ?? '').trim().toLowerCase();
    const bucket = groups.get(norm);
    if (bucket) bucket.push(id);
    else groups.set(norm, [id]);
  }
  const collidingIds = new Set<string>();
  for (const ids of groups.values()) {
    if (ids.length > 1) {
      for (const id of ids) collidingIds.add(id);
    }
  }
  return collidingIds;
}

/**
 * Resolves a set of final displayed labels guaranteed to be pairwise distinct
 * (case-insensitively) across all provided items, even under arbitrary adversarial name chains
 * or shared trailing ID suffixes.
 */
export function resolveDistinctLabels<T>(
  items: readonly T[],
  getId: (item: T) => string,
  formatBase: (item: T) => string,
  formatQualified: (item: T, stage: number) => string
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  const stageById = new Map<string, number>();
  for (const item of items) {
    const id = getId(item);
    labels.set(id, formatBase(item));
    stageById.set(id, 0);
  }

  for (let pass = 0; pass < 4; pass += 1) {
    const collidingIds = findCollidingLabelIds(items, getId, labels);
    if (collidingIds.size === 0) return labels;

    for (const item of items) {
      const id = getId(item);
      if (!collidingIds.has(id)) continue;
      const nextStage = (stageById.get(id) ?? 0) + 1;
      stageById.set(id, nextStage);
      labels.set(id, formatQualified(item, Math.min(nextStage, 3)));
    }
  }

  // If an adversarial multi-hop chain still collides after friendly passes, assign a
  // strictly injective unique prefix to every item so no two choices can ever share a label.
  if (findCollidingLabelIds(items, getId, labels).size > 0) {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!;
      const id = getId(item);
      labels.set(id, `#${index + 1} (${id}): ${formatBase(item)}`);
    }
  }
  return labels;
}

/**
 * Builds unique human- and screen-reader-distinguishable labels for Workspaces.
 * Final displayed strings are rechecked after formatting so crafted names cannot collide.
 */
export function buildWorkspaceLabels(
  workspaces: readonly ChannelWorkspaceOption[]
): ReadonlyMap<string, string> {
  return resolveDistinctLabels(
    workspaces,
    (item) => item.id,
    (item) => {
      const name = item.name.trim();
      return name.length > 0 ? name : `Unnamed workspace (${shortIdentifier(item.id)})`;
    },
    (item, stage) => {
      const base = item.name.trim() || 'Unnamed workspace';
      if (stage === 1) return `${base} (${shortIdentifier(item.id, 6)})`;
      if (stage === 2) return `${base} (${shortIdentifier(item.id, 12)})`;
      return `${base} [${item.id}]`;
    }
  );
}

/** Resolves a distinguishable Workspace display label from the label map. */
export function workspaceLabelFor(
  workspaceId: string,
  workspaceLabels: ReadonlyMap<string, string>
): string {
  return workspaceLabels.get(workspaceId) ?? `Workspace (${shortIdentifier(workspaceId)})`;
}

/** Describes who runs a connection so people know who can read its messages. */
export function formatConnectionOwner(
  owner: ChannelConnectionOwner,
  workspaceLabels: ReadonlyMap<string, string>,
  callerUserId?: string
): string {
  if (owner.kind === 'server') return 'Server connection';
  if (owner.kind === 'workspace') {
    return `Workspace · ${workspaceLabelFor(owner.id, workspaceLabels)}`;
  }
  return callerUserId && owner.id === callerUserId ? 'Personal (only you)' : 'Personal connection';
}

/**
 * Builds unique final displayed labels for connections, rechecking collisions after qualification.
 */
export function buildConnectionLabels(
  connections: readonly ChannelConnectionRecord[],
  programs: readonly ChannelProgramRecord[],
  workspaceLabels: ReadonlyMap<string, string>,
  callerUserId?: string
): ReadonlyMap<string, string> {
  const programNameById = new Map(programs.map((item) => [item.id, item.name]));
  return resolveDistinctLabels(
    connections,
    (item) => item.id,
    (item) => item.name.trim() || `Unnamed connection (${shortIdentifier(item.id)})`,
    (item, stage) => {
      const name = item.name.trim() || 'Unnamed connection';
      const prog = programNameById.get(item.program) ?? item.program;
      const owner = formatConnectionOwner(item.owner, workspaceLabels, callerUserId);
      if (stage === 1) return `${name} · ${prog} · ${owner} (${shortIdentifier(item.id, 6)})`;
      if (stage === 2) return `${name} · ${prog} · ${owner} (${shortIdentifier(item.id, 12)})`;
      return `${name} · ${prog} · ${owner} [${item.id}]`;
    }
  );
}

/** Describes a connection's negotiated direction from Core (`connection.input`). */
export function formatConnectionDirection(input: boolean | null): string {
  if (input === true) return 'Two-way';
  if (input === false) return 'Send only';
  return 'Direction not known yet';
}

/**
 * Describes the OpenKit destination of a Channel in plain, distinguishable words.
 * Preserves the exact count and quoted boundaries of scoped Workspaces so multiple Workspaces
 * never look like one Workspace containing commas or named "All your Workspaces".
 * Part A supports inbox destinations only and performs no Thread reads.
 */
export function formatInsideTarget(
  inside: ChannelInsideTarget,
  workspaceLabels: ReadonlyMap<string, string>
): string {
  if (inside.kind === 'inbox') {
    if (!inside.workspaces || inside.workspaces.length === 0) {
      return 'Inbox · All your Workspaces';
    }
    const count = inside.workspaces.length;
    const names = inside.workspaces.map((id) =>
      JSON.stringify(workspaceLabelFor(id, workspaceLabels))
    );
    return `Inbox · ${count} ${count === 1 ? 'Workspace' : 'Workspaces'}: ${names.join(', ')}`;
  }
  return `Agent · ${workspaceLabelFor(inside.workspace, workspaceLabels)}`;
}

/**
 * True when a string contains leading/trailing whitespace, repeated spaces, control characters,
 * or non-ASCII/zero-width/BiDi whitespace that HTML text collapses or hides from visual inspection.
 */
function hasUnfaithfulWhitespace(raw: string): boolean {
  if (raw !== raw.trim()) return true;
  if (raw.includes('  ')) return true;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0xa0) ||
      code === 0x1680 ||
      (code >= 0x2000 && code <= 0x200f) ||
      (code >= 0x2028 && code <= 0x202f) ||
      (code >= 0x205f && code <= 0x206f) ||
      code === 0x3000 ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Projects a Channel's outside end safely.
 * Send-only destinations (`place === sender`) are displayed once as a single destination;
 * two-way channels always keep sender and place as two separate fields and mark the pair
 * unidentifiable whenever secret redaction or unfaithful whitespace prevents faithful display.
 */
export function inspectOutsideEnd(
  outside: ChannelRecord['outside'],
  negotiatedInput: boolean | null
): OutsideEndDisplay {
  if (!outside) return { kind: 'none' };
  const redactedPlace = redactSecretShapedText(outside.place);
  const redactedSender = redactSecretShapedText(outside.sender);
  if (negotiatedInput === false && outside.place === outside.sender) {
    return { kind: 'destination', destination: redactedPlace };
  }
  const redacted = redactedSender !== outside.sender || redactedPlace !== outside.place;
  const unfaithfulWhitespace =
    hasUnfaithfulWhitespace(outside.sender) || hasUnfaithfulWhitespace(outside.place);
  const unidentifiableReason: 'redacted' | 'whitespace' | null = redacted
    ? 'redacted'
    : unfaithfulWhitespace
      ? 'whitespace'
      : null;
  const identifiable =
    unidentifiableReason === null &&
    redactedSender.trim().length > 0 &&
    redactedPlace.trim().length > 0;
  return {
    kind: 'pair',
    sender: redactedSender,
    place: redactedPlace,
    identifiable,
    unidentifiableReason,
  };
}

/**
 * Stable fingerprint of what Close channel would actually end, used to detect live changes
 * while the Close confirmation dialog is open.
 */
export function channelCloseFingerprint(
  channel: ChannelRecord,
  connectionLabel: string,
  insideLabel: string,
  outsideDisplay: OutsideEndDisplay
): string {
  return JSON.stringify({
    id: channel.id,
    connection: channel.connection,
    inside: channel.inside,
    outside: channel.outside,
    connectionLabel,
    insideLabel,
    outsideDisplay,
  });
}

/**
 * Checks whether an open one-time disclosure still belongs to a valid live owner
 * in a newer successful `channel.list` snapshot.
 */
export function isOneTimeSecretStillValid(
  secret: ChannelOneTimeSecret,
  inventory: ChannelInventory
): boolean {
  if (secret.kind === 'connection-key') {
    const conn = inventory.connections.find((item) => item.id === secret.connectionId);
    return Boolean(conn && conn.canManage);
  }
  const ch = inventory.channels.find((item) => item.id === secret.channelId);
  if (
    !ch ||
    ch.state !== 'waiting' ||
    ch.connection !== secret.connectionId ||
    ch.since !== secret.channelSince
  ) {
    return false;
  }
  return inventory.connections.some((item) => item.id === secret.connectionId);
}

/**
 * Computes the unique live-challenge identity key for a waiting Channel's outgoing code draft.
 * Returns null whenever no live challenge is active on the Channel.
 */
export function challengeDraftKey(channel: ChannelRecord, localResetSeq: number): string | null {
  if (channel.state !== 'waiting' || !channel.outside) return null;
  return `${channel.id}\0${channel.connection}\0${channel.since}\0${channel.outside.place}\0${channel.outside.sender}\0${localResetSeq}`;
}

/** True when a program declares a required setup field that cannot be entered yet. */
export function programRequiresVaultSetup(program: ChannelProgramRecord): boolean {
  return program.fields.some((field) => field.required);
}

/** Describes a Channel's current state using DESIGN.md §4.2 vocabulary and exact Core facts. */
export function describeChannelStatus(
  channel: ChannelRecord,
  connection: ChannelConnectionRecord | undefined
): PlainStatusDescription {
  const safeProblem = channel.problem ? redactSecretShapedText(channel.problem) : null;
  if (channel.state === 'waiting') {
    if (!connection) {
      return {
        tone: 'notice',
        label: 'Needs you',
        guidance:
          safeProblem ??
          'The connection for this channel is not available right now. Choose another ready connection or close this channel.',
      };
    }
    if (connection.input === false) {
      if (channel.outside) {
        return {
          tone: 'notice',
          label: 'Needs you',
          guidance:
            safeProblem ??
            'Confirmation started for the destination below. Once the code arrives there, enter it below within 10 minutes. Codes are cleared if the server restarts.',
        };
      }
      return {
        tone: 'notice',
        label: 'Needs you',
        guidance:
          safeProblem ??
          (connection.ready
            ? 'No active confirmation code is waiting for this channel. A code is valid for 10 minutes and is cleared if the server restarts.'
            : 'No active confirmation code is waiting. Start this connection program and wait until it shows Ready before starting a new confirmation.'),
      };
    }
    if (connection.input === true) {
      if (channel.outside) {
        return {
          tone: 'notice',
          label: 'Needs you',
          guidance:
            safeProblem ??
            'A confirmation code arrived from the account below. Check both the sender and place, and accept only if this is you.',
        };
      }
      return {
        tone: 'notice',
        label: 'Needs you',
        guidance:
          safeProblem ??
          (connection.ready
            ? 'No confirmation code has arrived yet. A code is valid for 10 minutes and is cleared if the server restarts. Send your code from the outside place, then select Refresh, or request a new code.'
            : 'Start this connection program and wait until it shows Ready before requesting a new confirmation code.'),
      };
    }
    return {
      tone: 'notice',
      label: 'Needs you',
      guidance:
        safeProblem ??
        'This connection has not reported its capabilities yet. Start the program and wait until it shows Ready before starting confirmation.',
    };
  }
  if (channel.state === 'open') {
    if (safeProblem) {
      return {
        tone: 'notice',
        label: 'Needs you',
        guidance: safeProblem,
      };
    }
    if (!connection) {
      return {
        tone: 'notice',
        label: 'Blocked',
        guidance: 'This channel is open, but its connection is unavailable right now.',
      };
    }
    if (!connection.enabled) {
      return {
        tone: 'neutral',
        label: 'Paused',
        guidance:
          'This channel is open, but its connection is turned off. Messages will not flow until the connection is enabled and ready.',
      };
    }
    if (!connection.ready) {
      return {
        tone: 'notice',
        label: 'Blocked',
        guidance:
          'This channel is open, but its connection program is not ready yet. Start the program and wait until it shows Ready so messages can flow.',
      };
    }
    return {
      tone: 'positive',
      label: 'Ready',
      guidance: 'Open and delivering messages between both ends.',
    };
  }
  return {
    tone: 'neutral',
    label: 'Paused',
    guidance:
      safeProblem ?? 'This channel is paused. Resume it whenever you want messages to flow again.',
  };
}

/** Describes a connection's current readiness and health strictly from Core facts. */
export function describeConnectionStatus(
  connection: ChannelConnectionRecord
): PlainStatusDescription {
  if (connection.problem) {
    return {
      tone: 'negative',
      label: 'Error',
      guidance: redactSecretShapedText(connection.problem),
    };
  }
  if (!connection.enabled) {
    return {
      tone: 'neutral',
      label: 'Paused',
      guidance: 'Turned off. Channels on this connection will not send or receive until enabled.',
    };
  }
  if (!connection.ready) {
    return {
      tone: 'neutral',
      label: 'Stopped',
      guidance:
        'Start this connection program and wait until it shows Ready before requesting a confirmation code.',
    };
  }
  return {
    tone: 'positive',
    label: 'Ready',
    guidance: connection.account
      ? `Connected as ${redactSecretShapedText(connection.account)}.`
      : 'Connected and ready to exchange messages.',
  };
}

/** Whether a Channel's authorization expires within 30 days (or has already expired). */
export function isChannelExpiringSoon(
  expiresAt: string | null,
  nowMs: number = Date.now()
): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  if (Number.isNaN(parsed)) return false;
  return parsed - nowMs <= EXPIRY_SOON_MS;
}

/**
 * True when an error means the server may or may not have applied the command.
 * Definite client refusals (400/401/403/404/409/422) are not uncertain.
 */
export function isUncertainActionError(error: unknown): boolean {
  if (error instanceof ApiCallError) {
    return ![400, 401, 403, 404, 409, 422].includes(error.status);
  }
  return true;
}

/** Maps a failed mutation error to honest plain-language guidance without leaking internals. */
export function describeChannelActionError(error: unknown, fallback: string): string {
  if (error instanceof ApiCallError) {
    if (error.status === 401) {
      return 'Sign in again to continue managing your channels.';
    }
    if (error.status === 403) {
      return 'Access denied. Check your current account permissions and try again.';
    }
    if (error.status === 404) {
      return 'That channel or connection is no longer available. Refresh to see the current list.';
    }
    if (error.status === 409) {
      return 'That item changed before your request finished. Refresh and check the current state.';
    }
    if (error.status === 400 || error.status === 422) {
      const safe = redactSecretShapedText(error.message).trim();
      return safe.length > 0 ? safe : fallback;
    }
    return "We couldn't confirm whether that change finished. Check the current list before trying again.";
  }
  return "We couldn't confirm whether that change finished. Check the current list before trying again.";
}
