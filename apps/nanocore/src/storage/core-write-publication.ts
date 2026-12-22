import type { HostTenureBinding } from './core-write-tenure.js';
import type { AbsoluteMonotonicDeadline } from './core-write-time.js';

/** Both authenticated close entries covered by the W7 target publication barrier (D1-W7, check §4). */
export type TargetCloseEntryKind = 'session-close' | 'close-disconnected';

/**
 * Exact close identity pinned while an external close waits on target publication (D1-W7, check §4).
 * After release, the closer rechecks successor state and original close eligibility rather than closing a successor.
 */
export interface ExactCloseIdentity {
  readonly originalOccurrenceKey: string;
  readonly closedGeneration: number;
  readonly observedAuthorityGeneration: number | null;
  readonly entry: TargetCloseEntryKind;
}

/** Stages tracked inside one per-target publication barrier (W7, D1-W7). */
export type TargetPublicationStage =
  | 'allocating'
  | 'ready-committing'
  | 'closing'
  | 'recovery-closing'
  | 'published'
  | 'lost';

/** Opaque token held exclusively by the transition owner so it can read its own intermediate stages by exact identity. */
export interface TargetPublicationToken {
  readonly targetId: string;
  readonly originalOccurrenceKey: string;
  readonly stage: TargetPublicationStage;
}

/**
 * Diagnostic instrumentation required by D1-W7 / B12 across both close entries and target transitions.
 */
export interface TargetPublicationDiagnostic {
  readonly owner: string;
  readonly originalKey: string;
  readonly stage: TargetPublicationStage;
  readonly firstFailedCheck: string | null;
  readonly waitReason: string | null;
  readonly posted: boolean;
}

/** Outcome returned to a dependent caller awaiting target publication within its own deadline. */
export type TargetPublicationWaitResult =
  | { readonly state: 'published'; readonly publishedGeneration: number }
  | {
      readonly state: 'recovery-required';
      readonly originalOccurrenceKey: string;
      readonly reason: string;
    }
  | { readonly state: 'caller-expired'; readonly waitReason: string }
  | { readonly state: 'caller-aborted'; readonly waitReason: string };

/**
 * Per-target publication barrier & synchronous session invalidation contract (W7, D1-W7, check §4).
 * - Dependent callers (external close, a Turn's NanoHost read) wait within their own remaining deadline, then recheck.
 * - Independent reads proceed without waiting.
 * - Waiter exit never cancels an accepted publication and never blocks a later publication.
 * - A lost transition becomes a recovery obligation, never a stuck barrier.
 */
export interface TargetPublicationBarrier {
  /** Opens or advances the target publication barrier for the transition owner. */
  beginPublication(
    targetId: string,
    originalOccurrenceKey: string,
    stage: Exclude<TargetPublicationStage, 'published' | 'lost'>
  ): TargetPublicationToken;

  /** Completes publication and wakes dependent waiters. */
  completePublication(token: TargetPublicationToken, publishedGeneration: number): void;

  /** Records a lost transition as an original-key recovery obligation and releases waiters cleanly. */
  markPublicationLost(token: TargetPublicationToken, reason: string): void;

  /**
   * Waits for an active publication on `targetId` within the caller's own `deadline` and optional `signal`.
   * Caller timeout/abort returns immediately without cancelling the underlying publication or blocking successors.
   */
  awaitPublished(
    targetId: string,
    deadline: AbsoluteMonotonicDeadline,
    signal?: AbortSignal
  ): Promise<TargetPublicationWaitResult>;

  /**
   * Synchronously revokes the transport session in Main: stops new dispatch immediately and races W4
   * decision words for undecided commands; decided commands settle by original key (D1-W5, D1-W7).
   */
  revokeSessionSynchronously(
    binding: Pick<HostTenureBinding, 'targetId' | 'connectionId' | 'connectionGeneration'>,
    closeIdentity: ExactCloseIdentity
  ): void;

  /**
   * Rechecks that the original authenticated connection is still current before post-await lease renewal or reply.
   * Eliminates stale `activeLeaseTarget` refresh across replacement sessions (D1-W5).
   */
  isOriginalConnectionCurrent(expected: HostTenureBinding): boolean;

  /** Observes active Ready connection registrations so entry and host-0 worker verify connectionId. */
  bindActiveConnectionObserver?(observer: (binding: HostTenureBinding) => void): void;

  /** Lists the root's currently registered Ready connections (read-only snapshot for worker reattach). */
  listActiveConnections?(): readonly HostTenureBinding[];
}

let defaultRevokeConnectionCommands: ((connectionId: string) => number) | null = null;

/** Registers the Database-owned connection-command revocation callback without creating a Hosts->Database cycle. */
export function registerDefaultRevokeConnectionCommands(
  revoke: (connectionId: string) => number
): void {
  defaultRevokeConnectionCommands = revoke;
}

/** Returns the registered connection-command revocation callback, if any. */
export function getDefaultRevokeConnectionCommands(): ((connectionId: string) => number) | null {
  return defaultRevokeConnectionCommands;
}
