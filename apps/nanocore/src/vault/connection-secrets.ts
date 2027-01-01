import { isDeepStrictEqual } from 'node:util';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { OperationError } from '../operation-error.js';
import { normalizeDestination } from './destination.js';
import {
  isHolderOpenHere,
  type ProgramHolderPlace,
  readCurrentProgramPlace,
} from './program-place.js';
import { type VaultBackend, VaultBackendError } from './vault-backend.js';
import {
  type ClaimVaultValueResult,
  claimVaultValue,
  closeProgramHoldersByPlaceOffMain,
  VaultClaimError,
} from './vault-claim.js';
import {
  registerVaultEndingListener,
  type VaultEndingNotice,
  type VaultEndingOwnerTarget,
} from './vault-endings.js';
import type { VaultFieldDeclaration } from './vault-native-codecs.js';
import {
  getVaultReferenceOffMain,
  listVaultGrantsOffMain,
  listVaultHomesOffMain,
  listVaultUseRecordsOffMain,
  markProgramSessionDeliveredOffMain,
  markProgramSessionExitedOffMain,
  removeConnectionSecretsOffMain,
  storeConnectionSecretOffMain,
  type VaultClaimRefusalCode,
  type VaultOwnerScopeTarget,
} from './vault-storage.js';

/** Owner of a channel connection; its secret item and grant live in that owner's Vault DB. */
export type VaultConnectionOwner =
  | { readonly ownerScope: 'server' }
  | { readonly ownerScope: 'workspace'; readonly workspaceId: string }
  | { readonly ownerScope: 'user'; readonly userId: string };

/** One secret field stored for a channel connection (purpose = 'custom', workersMayHold = false, peopleMaySee = false). */
export interface VaultConnectionSecretFieldInput {
  /** Field identifier returned to the program in `initialize.result.secrets[id]`, e.g. 'token' or 'botToken'. */
  readonly id: string;
  /** Exact field type ('concealed' for tokens/passwords, 'private-key' for keys, 'text' for non-secret config). */
  readonly type: 'concealed' | 'private-key' | 'text' | 'url' | 'file' | 'json';
  /** Secret value bytes or UTF-8 string; wiped from intermediate buffers after sealing. */
  readonly value: string | Uint8Array;
}

/** Input to create or replace the secret item and its sole `core-connection` grant(s) for one connection. */
export interface StoreConnectionSecretInput {
  readonly owner: VaultConnectionOwner;
  /** Random, never-reused connection ID (used as `vault_grants.connection_id`). */
  readonly connectionId: string;
  /** Human-readable label for Audit and Vault history (must contain no secret material). */
  readonly displayName: string;
  /** Actor storing or replacing the connection secret. */
  readonly actor: ActorRef;
  /** Named secret fields for this connection. */
  readonly fields: readonly VaultConnectionSecretFieldInput[];
  /**
   * Approved destination per field (exact origin or host:port, e.g. 'https://discord.com' or 'smtp.example.org:465').
   * Checked against the connection's live settings on every claim; a changed destination requires re-entering the secret.
   */
  readonly destinationsByField: Readonly<Record<string, string>>;
  /** Optional item expiry (ISO-8601 UTC). */
  readonly expiresAt?: string | null | undefined;
  /**
   * Optional optimistic binding to the exact item and version being edited. When set, the owner
   * transaction verifies `(referenceId, version)` still matches the connection's active secret
   * before rotating in place or replacing shape/destinations, so a concurrent removal or newer
   * edit always wins over a stale save.
   */
  readonly expected?: {
    readonly referenceId: string;
    readonly version: number;
  };
}

export interface StoreConnectionSecretResult {
  readonly referenceId: string;
  readonly version: number;
  readonly grantIdsByField: Readonly<Record<string, string>>;
  /** Actor who originally created the active secret item (`created_by_json`), preserved across rotations. */
  readonly createdBy: ActorRef | null;
  /** True when a prior secret was replaced in storage, but at least one ending wake-up listener failed or timed out. */
  readonly endingDispatchUnproved: boolean;
}

export interface RemoveConnectionSecretsResult {
  readonly revokedGrantCount: number;
  readonly revokedReferenceIds: readonly string[];
  /** True when storage removed the connection secret, but at least one ending wake-up listener failed or timed out. */
  readonly endingDispatchUnproved: boolean;
}

/** Input to claim one secret field for one registered channel-program session right before answering `initialize`. */
export interface ClaimConnectionFieldInput {
  readonly owner: VaultConnectionOwner;
  /** Unique session ID registered in memory before the first claim. */
  readonly sessionId: string;
  readonly connectionId: string;
  readonly field: string;
  /** Live destination from the connection's current settings; must match the grant's approved destination exactly. */
  readonly destination: string;
  /** Optional version binding when claiming multiple fields for one session. */
  readonly expectedVersion?: number | undefined;
}

/** Input to claim all secret fields for one registered channel-program session atomically before `initialize`. */
export interface ClaimConnectionFieldsInput {
  readonly owner: VaultConnectionOwner;
  readonly sessionId: string;
  readonly connectionId: string;
  /** Map of field ID -> live destination from the connection's current settings. */
  readonly destinationsByField: Readonly<Record<string, string>>;
}

/**
 * Refusal codes returned ONLY to Core and the connection manager.
 * Outside channel programs MUST only learn that startup was refused and never receive these codes.
 */
export type ConnectionSecretRefusalCode =
  | 'vault_locked'
  | 'secret_not_found'
  | 'secret_ended'
  | 'grant_ended'
  | 'secret_expired'
  | 'destination_mismatch'
  | 'owner_disabled'
  | 'workspace_closed'
  | 'session_stopped'
  | 'vault_unavailable';

export type ClaimConnectionFieldResult =
  | {
      readonly ok: true;
      readonly useId: string;
      readonly referenceId: string;
      readonly version: number;
      readonly grantId: string;
      readonly value: string;
      /** Earliest expiry across item and grant (ISO-8601 UTC), or null if none. Extension stops the session at this time. */
      readonly expiresAt: string | null;
    }
  | {
      readonly ok: false;
      readonly code: ConnectionSecretRefusalCode;
      readonly message: string;
    };

export type ClaimConnectionFieldsResult =
  | {
      readonly ok: true;
      readonly referenceId: string;
      readonly version: number;
      readonly useIdsByField: Readonly<Record<string, string>>;
      readonly grantIdsByField: Readonly<Record<string, string>>;
      readonly valuesByField: Readonly<Record<string, string>>;
      /** Earliest non-null expiry across all claimed fields, or null if none expires. */
      readonly expiresAt: string | null;
    }
  | {
      readonly ok: false;
      readonly code: ConnectionSecretRefusalCode;
      readonly message: string;
    };

/**
 * Wake-up delivered when an ending occurs (withdrawal, grant end/narrow, replacement, vault lock,
 * disabled owner, closed/restored/deleted Workspace) OR when the ending commit outcome is unknown.
 */
export interface ConnectionSecretEndingNotice {
  readonly reason:
    | 'withdrawn'
    | 'grant_ended'
    | 'replaced'
    | 'vault_locked'
    | 'owner_disabled'
    | 'workspace_closed'
    | 'connection_removed'
    | 'outcome_unknown';
  readonly owner: VaultConnectionOwner;
  /** Affected connection IDs (empty only on server-wide vault lock, where all active sessions stop). */
  readonly connectionIds: readonly string[];
  /** Specific session IDs known to Vault that must immediately register final stop and be killed. */
  readonly sessionIds: readonly string[];
  /** True when the ending was triggered without a confirmed commit (stop still mandatory; caller reports unknown). */
  readonly outcomeUnknown: boolean;
}

/**
 * Single Vault port consumed by `packages/channels` / `apps/nanocore/src/composition/channels.ts`.
 * No environment variable or provider-key fallback exists for connection secrets.
 */
export interface VaultConnectionSecretsPort {
  /**
   * Registers a live session in Vault's in-memory session index BEFORE its first claim.
   * Must be called before `startProgram` / before answering `initialize`, so an ending arriving
   * while the session is starting finds and permanently stops it.
   */
  registerSession(input: {
    readonly sessionId: string;
    readonly connectionId: string;
    readonly owner: VaultConnectionOwner;
  }): void;

  /**
   * Cancels an in-memory session registration when process spawn returned `not-started` before any
   * secret claim began. Removes only the in-memory entry without writing a fictional OS exit row.
   * Throws if any secret claim has already started for this session.
   */
  cancelUnstartedSession(sessionId: string): void;

  /** Stores or replaces the connection's secret item and `core-connection` grant(s) in one owner transaction. */
  storeConnectionSecret(input: StoreConnectionSecretInput): Promise<StoreConnectionSecretResult>;

  /**
   * Claims one field for a registered session as the last step before writing `initialize.result`.
   * Checks owner, item, grant, live destination, and non-stopped session in one storage step,
   * records `vault_use_records` with `holder_kind = 'program'`, `holder_id = sessionId`, and Core's
   * boot/namespace/init-start place, and only then decrypts and returns the field value.
   */
  claimConnectionField(input: ClaimConnectionFieldInput): Promise<ClaimConnectionFieldResult>;

  /**
   * Claims all requested fields for a registered session bound to one `(referenceId, version)`.
   * Hands off no partial values if any field fails or if an ending stops the session before the
   * final check after the last awaited claim; returns the earliest expiry across all fields.
   */
  claimConnectionFields(input: ClaimConnectionFieldsInput): Promise<ClaimConnectionFieldsResult>;

  /** Reads who stored the active secret for a connection (`created_by_json`) without opening values. */
  readConnectionSecretCreator(input: {
    readonly owner: VaultConnectionOwner;
    readonly connectionId: string;
  }): Promise<{
    readonly referenceId: string;
    readonly version: number;
    readonly createdBy: ActorRef | null;
  } | null>;

  /**
   * History-only arrival proof: call once when the NEXT valid JSON-RPC call after `initialize`
   * arrives on the same session pipe (never on a second `initialize`). Stamps `delivered_at`.
   */
  markConnectionSecretDelivered(input: {
    readonly owner: VaultConnectionOwner;
    readonly sessionId: string;
    readonly connectionId: string;
  }): Promise<void>;

  /**
   * Process-exit proof: call ONLY when the OS reports the exit of this exact session's child process
   * (never on sending a signal, closing a pipe, or timing out). Stamps `holder_ended_at` with
   * `holder_end_proof = 'exit'` and removes the session from the live in-memory index.
   */
  reportConnectionSessionExited(input: {
    readonly owner: VaultConnectionOwner;
    readonly sessionId: string;
    readonly connectionId: string;
  }): Promise<void>;

  /** Ends the connection's item and grants in one owner transaction and wakes active sessions. */
  removeConnectionSecrets(input: {
    readonly owner: VaultConnectionOwner;
    readonly connectionId: string;
    readonly actor: ActorRef;
  }): Promise<RemoveConnectionSecretsResult>;

  /**
   * Registers the channel runtime's wake-up handler. Vault awaits this handler BEFORE returning
   * the answer to the ending so the channel runtime has registered final stop on every affected
   * session (the handler does NOT wait for child OS exit; it marks stop final and signals kill).
   */
  onEnding(listener: (notice: ConnectionSecretEndingNotice) => Promise<void> | void): () => void;
}

/** One open connection-program holder read from durable `vault_use_records`. */
export interface OpenConnectionProgramHolder {
  readonly owner: VaultConnectionOwner;
  readonly connectionId: string;
  readonly sessionId: string;
  readonly referenceId: string;
  readonly grantId: string | null;
  readonly useIds: readonly string[];
  readonly arrived: boolean;
  readonly stopRequestedAt: string | null;
}

interface LiveConnectionSession {
  readonly sessionId: string;
  readonly connectionId: string;
  readonly owner: VaultConnectionOwner;
  readonly referenceIds: Set<string>;
  readonly grantIds: Set<string>;
  readonly useIds: Set<string>;
  claimStarted: boolean;
  stopped: boolean;
  arrived: boolean;
}

function ownerKey(owner: VaultEndingOwnerTarget): string {
  if (owner.ownerScope === 'server') return 'server';
  if (owner.ownerScope === 'workspace') return `workspace:${owner.workspaceId ?? ''}`;
  return `user:${owner.userId ?? ''}`;
}

function toConnectionOwner(owner: VaultEndingOwnerTarget): VaultConnectionOwner {
  if (owner.ownerScope === 'workspace' && owner.workspaceId) {
    return { ownerScope: 'workspace', workspaceId: owner.workspaceId };
  }
  if (owner.ownerScope === 'user' && owner.userId) {
    return { ownerScope: 'user', userId: owner.userId };
  }
  return { ownerScope: 'server' };
}

function mapClaimRefusalToConnectionCode(code: VaultClaimRefusalCode): ConnectionSecretRefusalCode {
  switch (code) {
    case 'vault-locked':
      return 'vault_locked';
    case 'reference-not-found':
      return 'secret_not_found';
    case 'reference-revoked':
    case 'version-expired':
      return 'secret_ended';
    case 'reference-expired':
      return 'secret_expired';
    case 'grant-not-found':
    case 'grant-inactive':
    case 'connection-mismatch':
    case 'field-invalid':
    case 'field-type-unsupported':
      return 'grant_ended';
    case 'destination-mismatch':
    case 'destination-unsupported-path':
    case 'grant-destination-missing':
      return 'destination_mismatch';
    case 'owner-disabled':
      return 'owner_disabled';
    case 'workspace-closed':
      return 'workspace_closed';
    case 'launch-stop-requested':
      return 'session_stopped';
    default:
      return 'vault_unavailable';
  }
}

export interface CreateVaultConnectionSecretsPortInput {
  readonly dataRoot: string;
  readonly vaultBackend: () => VaultBackend;
  readonly currentProgramPlace?: () => ProgramHolderPlace;
  readonly now?: () => string;
}

export interface ManagedVaultConnectionSecretsPort extends VaultConnectionSecretsPort {
  /** Unregisters this port from Vault ending notifications. */
  readonly dispose: () => void;
  /** Closes open program-holder records from earlier container starts (never restored records). */
  readonly closeOpenProgramHoldersOnStartup: () => Promise<{ readonly endedCount: number }>;
  /** Returns whether `sessionId` is currently marked stopped in the live session index. */
  readonly isSessionStopped: (sessionId: string) => boolean;
}

/**
 * Creates the single `VaultConnectionSecretsPort` backed by owner Vault DBs, single-step
 * `claimVaultValue`, and synchronous/awaited ending wake-ups (`A-VLT-9`, `A-VLT-10`, `A-VLT-33`).
 */
export function createVaultConnectionSecretsPort(
  input: CreateVaultConnectionSecretsPortInput
): ManagedVaultConnectionSecretsPort {
  const { dataRoot, vaultBackend } = input;
  const getPlace = input.currentProgramPlace ?? readCurrentProgramPlace;
  const explicitNow = input.now;
  const getNow = input.now ?? (() => new Date().toISOString());

  const sessions = new Map<string, LiveConnectionSession>();
  const endingListeners = new Set<(notice: ConnectionSecretEndingNotice) => Promise<void> | void>();

  const dispatchEnding = async (notice: VaultEndingNotice): Promise<void> => {
    const matched: LiveConnectionSession[] = [];
    const noticeOwnerKey = 'owner' in notice ? ownerKey(notice.owner) : null;

    // 1. SYNCHRONOUSLY match live sessions in memory (no DB read!) and mark final stop BEFORE awaiting.
    for (const session of sessions.values()) {
      let hit = false;
      switch (notice.kind) {
        case 'vault-locked':
          hit = true;
          break;
        case 'owner-disabled':
          hit = session.owner.ownerScope === 'user' && session.owner.userId === notice.userId;
          break;
        case 'workspace-closed':
          hit =
            session.owner.ownerScope === 'workspace' &&
            session.owner.workspaceId === notice.workspaceId;
          break;
        case 'connection-removed':
          hit =
            ownerKey(session.owner) === noticeOwnerKey &&
            session.connectionId === notice.connectionId;
          break;
        case 'reference-ended':
        case 'reference-replaced':
        case 'reference-narrowed':
          if (ownerKey(session.owner) === noticeOwnerKey) {
            // Stop sessions matching this connection (covers unknown-commit replacements without expected),
            // sessions known to hold this reference, and sessions still starting on this owner.
            hit =
              (notice.connectionId != null && session.connectionId === notice.connectionId) ||
              session.referenceIds.has(notice.referenceId) ||
              session.referenceIds.size === 0;
          }
          break;
        case 'grant-ended':
          if (ownerKey(session.owner) === noticeOwnerKey) {
            hit =
              session.grantIds.has(notice.grantId) ||
              (notice.connectionId != null && session.connectionId === notice.connectionId) ||
              (notice.referenceId != null && session.referenceIds.has(notice.referenceId)) ||
              (notice.outcome === 'unknown' && session.referenceIds.size === 0);
          }
          break;
      }
      if (hit) {
        session.stopped = true;
        matched.push(session);
      }
    }

    if (endingListeners.size === 0) return;

    const outcomeUnknown = 'outcome' in notice && notice.outcome === 'unknown';
    const reason: ConnectionSecretEndingNotice['reason'] = outcomeUnknown
      ? 'outcome_unknown'
      : notice.kind === 'vault-locked'
        ? 'vault_locked'
        : notice.kind === 'owner-disabled'
          ? 'owner_disabled'
          : notice.kind === 'workspace-closed'
            ? 'workspace_closed'
            : notice.kind === 'connection-removed'
              ? 'connection_removed'
              : notice.kind === 'reference-replaced'
                ? 'replaced'
                : notice.kind === 'grant-ended'
                  ? 'grant_ended'
                  : 'withdrawn';

    const resolvedOwner: VaultConnectionOwner =
      notice.kind === 'vault-locked'
        ? { ownerScope: 'server' }
        : notice.kind === 'owner-disabled'
          ? { ownerScope: 'user', userId: notice.userId }
          : notice.kind === 'workspace-closed'
            ? { ownerScope: 'workspace', workspaceId: notice.workspaceId }
            : toConnectionOwner(notice.owner);

    const connectionIds =
      notice.kind === 'vault-locked'
        ? []
        : [
            ...new Set([
              ...matched.map((s) => s.connectionId),
              ...(notice.kind === 'connection-removed' ? [notice.connectionId] : []),
              ...((notice.kind === 'reference-ended' ||
                notice.kind === 'reference-replaced' ||
                notice.kind === 'reference-narrowed') &&
              notice.connectionId
                ? [notice.connectionId]
                : []),
              ...(notice.kind === 'grant-ended' && notice.connectionId
                ? [notice.connectionId]
                : []),
            ]),
          ];
    const sessionIds = matched.map((s) => s.sessionId);

    // Avoid spurious notices when an unrelated reference/grant ended and matched zero connections/sessions.
    if (
      notice.kind !== 'vault-locked' &&
      notice.kind !== 'owner-disabled' &&
      notice.kind !== 'workspace-closed' &&
      notice.kind !== 'connection-removed' &&
      sessionIds.length === 0 &&
      connectionIds.length === 0
    ) {
      return;
    }

    const payload: ConnectionSecretEndingNotice = {
      reason,
      owner: resolvedOwner,
      connectionIds,
      sessionIds,
      outcomeUnknown,
    };

    const pending: Promise<unknown>[] = [];
    let listenerError: unknown;
    for (const listener of [...endingListeners]) {
      try {
        const res = listener(payload);
        if (res) pending.push(Promise.resolve(res));
      } catch (error) {
        listenerError ??= error;
        logRedactedErrorCause('vault.connection_ending_listener_failed', error, { reason });
      }
    }
    if (pending.length > 0) {
      const settled = await Promise.allSettled(pending);
      for (const item of settled) {
        if (item.status === 'rejected') {
          listenerError ??= item.reason;
          logRedactedErrorCause('vault.connection_ending_listener_failed', item.reason, { reason });
        }
      }
    }
    if (listenerError !== undefined) {
      throw listenerError;
    }
  };

  const unsubscribeVault = registerVaultEndingListener(dataRoot, dispatchEnding);

  return {
    registerSession({ sessionId, connectionId, owner }) {
      const existing = sessions.get(sessionId);
      if (existing) {
        if (
          existing.connectionId !== connectionId ||
          ownerKey(existing.owner) !== ownerKey(owner)
        ) {
          throw new Error(`Session "${sessionId}" is already registered for another connection.`);
        }
        return;
      }
      sessions.set(sessionId, {
        sessionId,
        connectionId,
        owner,
        referenceIds: new Set(),
        grantIds: new Set(),
        useIds: new Set(),
        claimStarted: false,
        stopped: false,
        arrived: false,
      });
    },

    cancelUnstartedSession(sessionId: string) {
      const session = sessions.get(sessionId);
      if (!session) return;
      if (session.claimStarted || session.useIds.size > 0) {
        throw new Error(
          `Connection session "${sessionId}" already started claiming secrets and cannot be cancelled as unstarted; report OS exit when the process ends.`
        );
      }
      session.stopped = true;
      sessions.delete(sessionId);
    },

    async storeConnectionSecret(storeInput) {
      const backend = vaultBackend();
      if (backend.health().state !== 'available') {
        throw new VaultBackendError('vault-locked', 'Vault is locked.');
      }
      if (!backend.storeFields || !backend.rotateFields) {
        throw new VaultBackendError(
          'backend-unavailable',
          'Multi-field Vault backend is unavailable.'
        );
      }
      if (storeInput.fields.length === 0) {
        throw new Error('Connection secret requires at least one field.');
      }
      const declarations: VaultFieldDeclaration[] = storeInput.fields.map((f) => ({
        id: f.id,
        type: f.type,
      }));
      const normalizedDestinations: Record<string, string> = {};
      for (const field of storeInput.fields) {
        const rawDest = storeInput.destinationsByField[field.id];
        if (!rawDest) {
          throw new Error(`Missing destination for connection secret field "${field.id}".`);
        }
        normalizedDestinations[field.id] = normalizeDestination(rawDest);
      }
      if (Object.keys(storeInput.destinationsByField).length !== storeInput.fields.length) {
        throw new Error('destinationsByField keys must match declared fields exactly.');
      }

      const existingActiveGrants = (
        await listVaultGrantsOffMain(dataRoot, storeInput.owner, { status: 'active' })
      ).filter(
        (g) =>
          g.connectionId === storeInput.connectionId &&
          g.allowedInjectionPaths.length === 1 &&
          g.allowedInjectionPaths[0] === 'core-connection'
      );
      const uniqueRefIds = [...new Set(existingActiveGrants.map((g) => g.vaultReferenceId))];
      let canReplaceInPlace: Awaited<ReturnType<typeof getVaultReferenceOffMain>> = null;
      if (uniqueRefIds.length === 1 && existingActiveGrants.length === storeInput.fields.length) {
        const candidateRefId = uniqueRefIds[0]!;
        const matchesExpected =
          !storeInput.expected || storeInput.expected.referenceId === candidateRefId;
        if (matchesExpected) {
          const ref = await getVaultReferenceOffMain(dataRoot, storeInput.owner, candidateRefId);
          if (
            ref &&
            ref.status === 'active' &&
            (!storeInput.expected || ref.currentVersion === storeInput.expected.version) &&
            ref.fields &&
            isDeepStrictEqual(ref.fields, declarations) &&
            storeInput.fields.every((f) => {
              const g = existingActiveGrants.find((candidate) => candidate.field === f.id);
              return (
                g?.destination != null &&
                normalizeDestination(g.destination) === normalizedDestinations[f.id]
              );
            })
          ) {
            canReplaceInPlace = ref;
          }
        }
      }

      if (canReplaceInPlace) {
        let captured: StoreConnectionSecretResult | null = null;
        const rotation = backend.rotateFields(
          {
            reference: canReplaceInPlace,
            fields: storeInput.fields.map((f) => ({ id: f.id, value: f.value })),
          },
          async (_version, sealed) => {
            const stored = await storeConnectionSecretOffMain(dataRoot, {
              mode: 'replace',
              ownerScope: storeInput.owner.ownerScope,
              ...(storeInput.owner.ownerScope === 'workspace'
                ? { workspaceId: storeInput.owner.workspaceId }
                : {}),
              ...(storeInput.owner.ownerScope === 'user'
                ? { userId: storeInput.owner.userId }
                : {}),
              actor: storeInput.actor,
              connectionId: storeInput.connectionId,
              displayName: storeInput.displayName,
              referenceId: canReplaceInPlace.referenceId,
              expectedVersion: storeInput.expected?.version ?? canReplaceInPlace.currentVersion,
              fields: declarations,
              destinationsByField: normalizedDestinations,
              expiresAt: storeInput.expiresAt ?? null,
              sealed,
            });
            captured = {
              referenceId: stored.reference.referenceId,
              version: stored.version,
              grantIdsByField: stored.grantIdsByField,
              createdBy: stored.reference.createdBy ?? null,
              endingDispatchUnproved: stored.endingDispatchUnproved,
            };
            return stored.reference;
          }
        );
        try {
          await rotation;
          return captured!;
        } catch (error) {
          if (
            !(error instanceof OperationError) ||
            error.code !== 'vault_reference_inactive' ||
            error.storageCheck !== 'connection-replace-expired'
          ) {
            throw error;
          }
        }
      }

      // An expired item needs a new seal. Bind the new write to the version we tried to rotate.
      const expected = canReplaceInPlace
        ? { referenceId: canReplaceInPlace.referenceId, version: canReplaceInPlace.currentVersion }
        : storeInput.expected;
      const referenceId = allocateEntityId('vault');
      const grantIdsByField: Record<string, string> = {};
      for (const field of storeInput.fields) {
        grantIdsByField[field.id] = allocateEntityId('grant');
      }
      let captured: StoreConnectionSecretResult | null = null;
      await backend.storeFields(
        {
          referenceId,
          declarations,
          fields: storeInput.fields.map((f) => ({ id: f.id, value: f.value })),
          metadata: storeInput.owner,
        },
        async (_version, sealed) => {
          const stored = await storeConnectionSecretOffMain(dataRoot, {
            mode: 'create',
            ownerScope: storeInput.owner.ownerScope,
            ...(storeInput.owner.ownerScope === 'workspace'
              ? { workspaceId: storeInput.owner.workspaceId }
              : {}),
            ...(storeInput.owner.ownerScope === 'user' ? { userId: storeInput.owner.userId } : {}),
            actor: storeInput.actor,
            connectionId: storeInput.connectionId,
            displayName: storeInput.displayName,
            referenceId,
            ...(expected
              ? { expectedReferenceId: expected.referenceId, expectedVersion: expected.version }
              : {}),
            fields: declarations,
            destinationsByField: normalizedDestinations,
            grantIdsByField,
            expiresAt: storeInput.expiresAt ?? null,
            sealed,
          });
          captured = {
            referenceId: stored.reference.referenceId,
            version: stored.version,
            grantIdsByField: stored.grantIdsByField,
            createdBy: stored.reference.createdBy ?? null,
            endingDispatchUnproved: stored.endingDispatchUnproved,
          };
          return stored.reference;
        }
      );
      return captured!;
    },

    async claimConnectionField(claimInput) {
      const session = sessions.get(claimInput.sessionId);
      if (
        !session ||
        session.stopped ||
        session.connectionId !== claimInput.connectionId ||
        ownerKey(session.owner) !== ownerKey(claimInput.owner)
      ) {
        return {
          ok: false,
          code: 'session_stopped',
          message: 'Connection session is not active or has already been stopped.',
        };
      }

      const backend = vaultBackend();
      if (backend.health().state !== 'available') {
        return {
          ok: false,
          code: 'vault_locked',
          message: 'Vault is locked.',
        };
      }

      let grants: Awaited<ReturnType<typeof listVaultGrantsOffMain>>;
      try {
        grants = await listVaultGrantsOffMain(dataRoot, claimInput.owner);
      } catch {
        return {
          ok: false,
          code: 'vault_unavailable',
          message: 'Connection Vault storage could not be read.',
        };
      }
      const matching = grants.filter(
        (g) => g.connectionId === claimInput.connectionId && g.field === claimInput.field
      );
      const activeGrant = matching.find((g) => g.status === 'active');
      if (!activeGrant) {
        const hadEnded = matching.length > 0;
        return {
          ok: false,
          code: hadEnded ? 'grant_ended' : 'secret_not_found',
          message: hadEnded
            ? 'Connection secret grant has ended.'
            : 'No secret grant exists for this connection field.',
        };
      }

      // Bind reference and grant to the live session BEFORE awaiting the claim so concurrent endings find it.
      session.referenceIds.add(activeGrant.vaultReferenceId);
      session.grantIds.add(activeGrant.grantId);

      // Re-check before starting the storage claim in case an ending arrived during grant lookup.
      if (session.stopped) {
        return {
          ok: false,
          code: 'session_stopped',
          message: 'Connection session was stopped before claim.',
        };
      }

      let claimed: ClaimVaultValueResult;
      session.claimStarted = true;
      try {
        claimed = await claimVaultValue({
          dataRoot,
          backend,
          owner: claimInput.owner,
          referenceId: activeGrant.vaultReferenceId,
          ...(claimInput.expectedVersion !== undefined
            ? { expectedVersion: claimInput.expectedVersion }
            : {}),
          resolvingPath: 'grant',
          grantId: activeGrant.grantId,
          field: claimInput.field,
          injectionPath: 'core-connection',
          connectionId: claimInput.connectionId,
          destination: claimInput.destination,
          holderKind: 'program',
          holderId: claimInput.sessionId,
          holderPlace: getPlace(),
          ...(explicitNow ? { now: explicitNow } : {}),
        });
      } catch (error) {
        if (error instanceof VaultClaimError) {
          return {
            ok: false,
            code: mapClaimRefusalToConnectionCode(error.refusalCode),
            message: error.message,
          };
        }
        return {
          ok: false,
          code: 'vault_unavailable',
          message: 'Connection secret claim failed.',
        };
      }

      session.useIds.add(claimed.use.useId);

      // Handoff barrier: if an ending registered final stop while this claim was in flight,
      // wipe the decrypted bytes and refuse handoff. The use record stays in history.
      if (session.stopped) {
        claimed.value.fill(0);
        return {
          ok: false,
          code: 'session_stopped',
          message: 'Connection session was stopped before secret handoff.',
        };
      }

      const value = claimed.value.toString('utf8');
      claimed.value.fill(0);
      return {
        ok: true,
        useId: claimed.use.useId,
        referenceId: activeGrant.vaultReferenceId,
        version: claimed.reference.currentVersion,
        grantId: activeGrant.grantId,
        value,
        expiresAt: claimed.use.valueExpiresAt ?? null,
      };
    },

    async claimConnectionFields(claimInput) {
      const fieldNames = Object.keys(claimInput.destinationsByField);
      if (fieldNames.length === 0) {
        return {
          ok: false,
          code: 'secret_not_found',
          message: 'At least one connection secret field must be claimed.',
        };
      }
      const session = sessions.get(claimInput.sessionId);
      if (
        !session ||
        session.stopped ||
        session.connectionId !== claimInput.connectionId ||
        ownerKey(session.owner) !== ownerKey(claimInput.owner)
      ) {
        return {
          ok: false,
          code: 'session_stopped',
          message: 'Connection session is not active or has already been stopped.',
        };
      }
      const backend = vaultBackend();
      if (backend.health().state !== 'available') {
        return { ok: false, code: 'vault_locked', message: 'Vault is locked.' };
      }

      let grants: Awaited<ReturnType<typeof listVaultGrantsOffMain>>;
      try {
        grants = await listVaultGrantsOffMain(dataRoot, claimInput.owner);
      } catch {
        return {
          ok: false,
          code: 'vault_unavailable',
          message: 'Connection Vault storage could not be read.',
        };
      }
      const selectedGrants: Array<{
        readonly field: string;
        readonly grant: (typeof grants)[number];
      }> = [];
      let boundReferenceId: string | null = null;
      for (const field of fieldNames) {
        const matching = grants.filter(
          (g) => g.connectionId === claimInput.connectionId && g.field === field
        );
        const activeGrant = matching.find((g) => g.status === 'active');
        if (!activeGrant) {
          const hadEnded = matching.length > 0;
          return {
            ok: false,
            code: hadEnded ? 'grant_ended' : 'secret_not_found',
            message: hadEnded
              ? 'Connection secret grant has ended.'
              : `No secret grant exists for connection field "${field}".`,
          };
        }
        if (boundReferenceId === null) {
          boundReferenceId = activeGrant.vaultReferenceId;
        } else if (boundReferenceId !== activeGrant.vaultReferenceId) {
          return {
            ok: false,
            code: 'secret_ended',
            message: 'Connection fields do not belong to one single secret item.',
          };
        }
        selectedGrants.push({ field, grant: activeGrant });
      }
      if (!boundReferenceId) {
        return { ok: false, code: 'secret_not_found', message: 'Connection secret was not found.' };
      }
      const ref = await getVaultReferenceOffMain(dataRoot, claimInput.owner, boundReferenceId);
      if (!ref) {
        return { ok: false, code: 'secret_not_found', message: 'Connection secret was not found.' };
      }
      if (ref.status !== 'active') {
        return { ok: false, code: 'secret_ended', message: 'Connection secret has ended.' };
      }
      const boundVersion = ref.currentVersion;

      // Bind the session to the single item and all grants BEFORE the first claim so concurrent endings find it.
      session.referenceIds.add(boundReferenceId);
      for (const { grant } of selectedGrants) session.grantIds.add(grant.grantId);
      if (session.stopped) {
        return {
          ok: false,
          code: 'session_stopped',
          message: 'Connection session was stopped before claim.',
        };
      }

      const claimedBuffers: Array<{
        readonly field: string;
        readonly grantId: string;
        readonly claimed: ClaimVaultValueResult;
      }> = [];
      const wipeAll = () => {
        for (const entry of claimedBuffers) entry.claimed.value.fill(0);
        claimedBuffers.length = 0;
      };

      for (const { field, grant } of selectedGrants) {
        if (session.stopped) {
          wipeAll();
          return {
            ok: false,
            code: 'session_stopped',
            message: 'Connection session was stopped during multi-field claim.',
          };
        }
        let claimed: ClaimVaultValueResult;
        session.claimStarted = true;
        try {
          claimed = await claimVaultValue({
            dataRoot,
            backend,
            owner: claimInput.owner,
            referenceId: boundReferenceId,
            expectedVersion: boundVersion,
            resolvingPath: 'grant',
            grantId: grant.grantId,
            field,
            injectionPath: 'core-connection',
            connectionId: claimInput.connectionId,
            destination: claimInput.destinationsByField[field]!,
            holderKind: 'program',
            holderId: claimInput.sessionId,
            holderPlace: getPlace(),
            ...(explicitNow ? { now: explicitNow } : {}),
          });
        } catch (error) {
          wipeAll();
          if (error instanceof VaultClaimError) {
            return {
              ok: false,
              code: mapClaimRefusalToConnectionCode(error.refusalCode),
              message: error.message,
            };
          }
          return {
            ok: false,
            code: 'vault_unavailable',
            message: 'Connection secret claim failed.',
          };
        }
        session.useIds.add(claimed.use.useId);
        claimedBuffers.push({ field, grantId: grant.grantId, claimed });
      }

      // Final stop recheck AFTER the last awaited claim and BEFORE materializing strings for `initialize`.
      if (session.stopped) {
        wipeAll();
        return {
          ok: false,
          code: 'session_stopped',
          message: 'Connection session was stopped before secret handoff.',
        };
      }

      const useIdsByField: Record<string, string> = {};
      const grantIdsByField: Record<string, string> = {};
      const valuesByField: Record<string, string> = {};
      let earliestExpiry: string | null = null;
      let earliestExpiryMs = Number.POSITIVE_INFINITY;

      for (const { field, grantId, claimed } of claimedBuffers) {
        useIdsByField[field] = claimed.use.useId;
        grantIdsByField[field] = grantId;
        valuesByField[field] = claimed.value.toString('utf8');
        claimed.value.fill(0);
        const exp = claimed.use.valueExpiresAt ?? null;
        if (exp !== null) {
          const ms = Date.parse(exp);
          if (Number.isFinite(ms) && ms < earliestExpiryMs) {
            earliestExpiryMs = ms;
            earliestExpiry = exp;
          }
        }
      }
      claimedBuffers.length = 0;

      return {
        ok: true,
        referenceId: boundReferenceId,
        version: boundVersion,
        useIdsByField,
        grantIdsByField,
        valuesByField,
        expiresAt: earliestExpiry,
      };
    },

    async readConnectionSecretCreator({ owner, connectionId }) {
      const grants = (await listVaultGrantsOffMain(dataRoot, owner, { status: 'active' })).filter(
        (g) =>
          g.connectionId === connectionId &&
          g.allowedInjectionPaths.length === 1 &&
          g.allowedInjectionPaths[0] === 'core-connection'
      );
      const uniqueRefIds = [...new Set(grants.map((g) => g.vaultReferenceId))];
      if (uniqueRefIds.length !== 1) return null;
      const ref = await getVaultReferenceOffMain(dataRoot, owner, uniqueRefIds[0]!);
      if (!ref || ref.status !== 'active') return null;
      return {
        referenceId: ref.referenceId,
        version: ref.currentVersion,
        createdBy: ref.createdBy ?? null,
      };
    },

    async markConnectionSecretDelivered({ owner, sessionId, connectionId }) {
      const session = sessions.get(sessionId);
      if (session?.arrived) return;
      await markProgramSessionDeliveredOffMain(dataRoot, owner, {
        sessionId,
        connectionId,
        deliveredAt: getNow(),
      });
      if (session && sessions.get(sessionId) === session) {
        session.arrived = true;
      }
    },

    async reportConnectionSessionExited({ owner, sessionId, connectionId }) {
      const session = sessions.get(sessionId);
      if (session) {
        session.stopped = true;
      }
      await markProgramSessionExitedOffMain(dataRoot, owner, {
        sessionId,
        connectionId,
        endedAt: getNow(),
      });
      sessions.delete(sessionId);
    },

    async removeConnectionSecrets({ owner, connectionId, actor }) {
      const removed = await removeConnectionSecretsOffMain(dataRoot, {
        owner,
        connectionId,
        actor,
        now: getNow(),
      });
      return {
        revokedGrantCount: removed.revokedGrantCount,
        revokedReferenceIds: removed.revokedReferenceIds,
        endingDispatchUnproved: removed.endingDispatchUnproved,
      };
    },

    onEnding(listener) {
      endingListeners.add(listener);
      return () => {
        endingListeners.delete(listener);
      };
    },

    dispose() {
      unsubscribeVault();
      endingListeners.clear();
      sessions.clear();
    },

    closeOpenProgramHoldersOnStartup() {
      return closeProgramHoldersByPlaceOffMain(dataRoot, getPlace(), getNow());
    },

    isSessionStopped(sessionId: string): boolean {
      return sessions.get(sessionId)?.stopped ?? false;
    },
  };
}

/**
 * Lists open connection-program holders (`holder_kind = 'program' AND holder_ended_at IS NULL`)
 * for a reference, grant, or owner, used by withdrawal previews and answers (`A-VLT-10`).
 */
export async function listOpenConnectionProgramHoldersOffMain(
  dataRoot: string,
  filter: {
    readonly owner?: VaultOwnerScopeTarget | undefined;
    readonly referenceId?: string | undefined;
    readonly grantId?: string | undefined;
    readonly connectionId?: string | undefined;
  }
): Promise<readonly OpenConnectionProgramHolder[]> {
  const owners: VaultConnectionOwner[] = [];
  if (filter.owner) {
    owners.push(toConnectionOwner(filter.owner));
  } else {
    owners.push({ ownerScope: 'server' });
    const homes = await listVaultHomesOffMain(dataRoot);
    for (const ws of homes.workspaces) {
      if (ws.lifecycleState !== 'active') continue;
      owners.push({ ownerScope: 'workspace', workspaceId: ws.workspaceId });
    }
    for (const userId of homes.userIds) {
      owners.push({ ownerScope: 'user', userId });
    }
  }

  const grouped = new Map<
    string,
    {
      owner: VaultConnectionOwner;
      connectionId: string;
      sessionId: string;
      referenceId: string;
      grantId: string | null;
      useIds: string[];
      arrived: boolean;
      stopRequestedAt: string | null;
    }
  >();

  for (const owner of owners) {
    let uses: Awaited<ReturnType<typeof listVaultUseRecordsOffMain>>;
    try {
      uses = await listVaultUseRecordsOffMain(dataRoot, owner, {
        ...(filter.referenceId ? { vaultReferenceId: filter.referenceId } : {}),
        ...(filter.grantId ? { grantId: filter.grantId } : {}),
        ...(filter.connectionId ? { connectionId: filter.connectionId } : {}),
        holderKind: 'program',
        outcome: 'succeeded',
      });
    } catch {
      continue;
    }
    for (const use of uses) {
      if (!isHolderOpenHere(use)) continue;
      const connectionId = use.connectionId ?? 'unknown';
      const sessionId = use.holderId ?? use.useId;
      const key = `${ownerKey(owner)}\0${connectionId}\0${sessionId}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.useIds.push(use.useId);
        if (use.deliveredAt != null) existing.arrived = true;
        if (use.stopRequestedAt != null && existing.stopRequestedAt === null) {
          existing.stopRequestedAt = use.stopRequestedAt;
        }
      } else {
        grouped.set(key, {
          owner,
          connectionId,
          sessionId,
          referenceId: use.vaultReferenceId,
          grantId: use.grantId,
          useIds: [use.useId],
          arrived: use.deliveredAt != null,
          stopRequestedAt: use.stopRequestedAt ?? null,
        });
      }
    }
  }

  return [...grouped.values()];
}
