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
/** Outside end address returned after confirmation or candidate receipt. */
export type ChannelOutsideEnd = NonNullable<ChannelRecord['outside']>;
/** Connection owner union. */
export type ChannelConnectionOwner = ChannelConnectionRecord['owner'];

/** Authorized Workspace summary projected for selectors and labels. */
export interface ChannelWorkspaceOption {
  readonly id: string;
  readonly name: string;
}

/** One-time secret shown once in a dedicated modal and cleared on close. */
export type ChannelOneTimeSecret =
  | {
      readonly kind: 'connection-key';
      readonly connectionName: string;
      readonly value: string;
    }
  | {
      readonly kind: 'channel-code';
      readonly connectionName: string;
      readonly value: string;
    };

/** Plain-language status projection for a Channel or connection. */
export interface PlainStatusDescription {
  readonly tone: StatusTone;
  readonly label: string;
  readonly guidance: string;
}

/** Thirty-day window in which a Channel expiry notice is shown. */
const EXPIRY_SOON_MS = 30 * 24 * 60 * 60 * 1000;

/** Formats an ISO timestamp for calm human reading. */
export function formatChannelTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Resolves a Workspace display name without falling back to a raw identifier. */
export function workspaceNameFor(
  workspaceId: string,
  workspaces: readonly ChannelWorkspaceOption[]
): string {
  const found = workspaces.find((item) => item.id === workspaceId)?.name.trim();
  return found && found.length > 0 ? found : 'Unnamed workspace';
}

/** Describes who runs a connection so people know who can read its messages. */
export function formatConnectionOwner(
  owner: ChannelConnectionOwner,
  workspaces: readonly ChannelWorkspaceOption[],
  callerUserId?: string
): string {
  if (owner.kind === 'server') return 'Server connection';
  if (owner.kind === 'workspace') {
    return `Workspace · ${workspaceNameFor(owner.id, workspaces)}`;
  }
  return callerUserId && owner.id === callerUserId ? 'Personal (only you)' : 'Personal connection';
}

/** Describes the OpenKit destination of a Channel in plain words. */
export function formatInsideTarget(
  inside: ChannelInsideTarget,
  workspaces: readonly ChannelWorkspaceOption[]
): string {
  if (inside.kind === 'inbox') {
    if (!inside.workspaces || inside.workspaces.length === 0) {
      return 'Inbox · All your Workspaces';
    }
    const names = inside.workspaces.map((id) => workspaceNameFor(id, workspaces));
    return `Inbox · ${names.join(', ')}`;
  }
  return `Agent · ${workspaceNameFor(inside.workspace, workspaces)} · ${inside.target}`;
}

/** Formats the confirmed or pending outside place and sender without leaking secret patterns. */
export function formatOutsideEnd(outside: ChannelRecord['outside']): string {
  if (!outside) return 'Not confirmed yet';
  const place = redactSecretShapedText(outside.place);
  const sender = redactSecretShapedText(outside.sender);
  return place === sender ? place : `${sender} (${place})`;
}

/** Describes a Channel's current state using DESIGN.md §4.2 status vocabulary and next step. */
export function describeChannelStatus(
  channel: ChannelRecord,
  program: ChannelProgramRecord | undefined
): PlainStatusDescription {
  const safeProblem = channel.problem ? redactSecretShapedText(channel.problem) : null;
  if (channel.state === 'waiting') {
    if (program && !program.input) {
      return {
        tone: 'notice',
        label: 'Needs you',
        guidance:
          safeProblem ??
          'OpenKit sent a confirmation code to your destination. Enter it below to turn this channel on.',
      };
    }
    if (channel.outside) {
      return {
        tone: 'notice',
        label: 'Needs you',
        guidance:
          safeProblem ??
          'A confirmation code arrived from the account below. Check that it belongs to you, then confirm.',
      };
    }
    return {
      tone: 'notice',
      label: 'Needs you',
      guidance:
        safeProblem ??
        'Send your confirmation code from the outside place, then select Refresh to confirm the account.',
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

/** Describes a connection's current health and next step. */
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
  return {
    tone: 'positive',
    label: 'Ready',
    guidance: connection.account
      ? `Connected as ${redactSecretShapedText(connection.account)}.`
      : 'Enabled and ready for connection activity.',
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
 * UI-clarity helper deciding whether to offer connection management controls.
 * NanoCore enforces real authorization on every request.
 */
export function canManageConnection(
  connection: ChannelConnectionRecord,
  callerUserId: string | undefined,
  canManageServer: boolean,
  authorizedWorkspaceIds: ReadonlySet<string>
): boolean {
  if (connection.owner.kind === 'user') {
    return Boolean(callerUserId && connection.owner.id === callerUserId);
  }
  if (connection.owner.kind === 'server') {
    return canManageServer;
  }
  return authorizedWorkspaceIds.has(connection.owner.id);
}

/** Maps a failed mutation error to honest plain-language guidance without leaking internals. */
export function describeChannelActionError(error: unknown, fallback: string): string {
  if (error instanceof ApiCallError) {
    if (error.status === 401 || error.status === 403) {
      return 'Access denied. Check your current account permissions and try again.';
    }
    if (error.status === 404) {
      return 'That channel or connection is no longer available. Refresh to see the current list.';
    }
    if (error.status === 409) {
      return 'That item changed before your request finished. Refresh and check the current state.';
    }
    if (error.status === 400) {
      const safe = redactSecretShapedText(error.message).trim();
      return safe.length > 0 ? safe : fallback;
    }
    return "We couldn't confirm whether that change finished. Refresh and check the list before trying again.";
  }
  return "We couldn't confirm whether that change finished. Refresh and check the list before trying again.";
}
