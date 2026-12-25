import { createHash } from 'node:crypto';
import type { AgentEnvironmentPackage } from '@openkit/config-schema';
import {
  isSealedTurnTerminal,
  ListThreadItemsResponseSchema,
  ProductTurnSchema,
} from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import type { CoreServices } from '../composition/core-module.js';
import { StoreRecordNotFoundError } from '../lib/store-errors.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import {
  findWorkerAdmissionForInferenceOffMain,
  listSandboxPeersForTurnOffMain,
  type SandboxPeerParticipant,
  type SandboxPeersForTurn,
} from '../storage/execution-turn-storage-ops.js';
import {
  parseToolArguments as parse,
  WorkListPeersArgsSchema,
  WorkReadPeerArgsSchema,
} from './openkit-work-supply.js';
import {
  getThread,
  listThreadItems,
  listThreadTurnMetadata,
  workspaceHistory,
} from './work-history.js';
import { readerOf } from './worker-context.js';
import {
  type CallingWorker,
  type CheckedCall,
  resultTooLong,
  type ToolUse,
} from './worker-tool-server.js';

/*
 * Peer visibility Tools for shared Sandboxes: `work.peer.list` and `work.peer.read`.
 *
 * Every call resolves the caller's live Agent-scoped Thread read rights anew through `readerOf`
 * (person Workspace authority less every Thread closed to this Agent by Workspace Policy and every
 * private Thread of another person). Any co-resident peer whose Thread the calling Worker may not
 * read is omitted completely from `work.peer.list` (no handle, id, name, or count) and returns
 * `not_found` from `work.peer.read` so existence cannot be probed.
 */

type Tool = (worker: CallingWorker, value: unknown, use: ToolUse) => CheckedCall;

const PEER_VISIBLE_ITEM_TYPES = new Set([
  'user-message',
  'assistant-message',
  'plan',
  'tool-call',
  'status',
]);

/** Derives an opaque handle valid only within the calling Turn for one co-resident participant. */
function peerHandleFor(
  callerTurnId: string,
  callerLaunchId: string,
  sandboxRuntimeId: string,
  peerParticipantId: string
): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'openkit-peer-v1',
        callerTurnId,
        callerLaunchId,
        sandboxRuntimeId,
        peerParticipantId,
      ])
    )
    .digest('base64url')
    .slice(0, 22);
  return `peer_${digest}`;
}

const peerNotFound = () => new OperationError('not_found', 'Peer not found.', 404);

/** Opens `work.peer.list` and `work.peer.read` for the built-in `openkit-work` server. */
export function createWorkPeerTools(services: CoreServices) {
  const { dataRoot } = services;

  /**
   * Resolves the caller's live Agent-scoped History scope and current open peers in the caller's
   * exact Sandbox incarnation. Re-evaluated on every call (never cached).
   */
  async function loadPeerContext(
    environment: AgentEnvironmentPackage,
    use: ToolUse
  ): Promise<{
    readonly scope: ReturnType<typeof workspaceHistory> & { readonly signal: AbortSignal };
    readonly snapshot: SandboxPeersForTurn | null;
  }> {
    await use.authorize();
    const { workspaceId, threadId, turnId, launchId, triggerActor, requestId } = environment.scope;
    const packageSnapshotId = environment.snapshotId;
    const authority = await findWorkerAdmissionForInferenceOffMain(
      dataRoot,
      { workspaceId, threadId, turnId, launchId, packageSnapshotId },
      use.signal
    );
    if (!authority) {
      throw new OperationError(
        'turn_not_active',
        'The Turn of this Worker does not run any more.',
        409
      );
    }
    const { caller } = await readerOf(services, {
      workspaceId,
      turn: { id: turnId, threadId, triggerActor },
      agentId: environment.agent.agentId,
      launchId,
      packageSnapshotId,
      requestId: requestId ?? turnId,
      authority,
    }).catch((error: unknown) => {
      logRedactedErrorCause('work_peer_not_admitted', error);
      throw new OperationError(
        'peer_unavailable',
        'This Worker may not inspect peers right now.',
        403,
        { cause: error }
      );
    });
    let snapshot: SandboxPeersForTurn | null;
    try {
      snapshot = await listSandboxPeersForTurnOffMain(
        dataRoot,
        { workspaceId, threadId, turnId, launchId },
        use.signal
      );
    } catch (error) {
      if (error instanceof ControlStoreWorkerError && error.code === 'not-open') {
        snapshot = null;
      } else {
        throw error;
      }
    }
    return {
      scope: { ...workspaceHistory(dataRoot, workspaceId, caller), signal: use.signal },
      snapshot,
    };
  }

  /**
   * Reads a peer's Thread metadata only when the caller currently has Agent-scoped `thread.read`.
   * Returns null for private Threads, Policy-denied Threads, or deleted Threads.
   */
  async function readVisiblePeerThread(
    scope: ReturnType<typeof workspaceHistory> & { readonly signal: AbortSignal },
    peer: SandboxPeerParticipant
  ) {
    try {
      return await getThread(scope, peer.threadId);
    } catch (error) {
      if (error instanceof StoreRecordNotFoundError) return null;
      throw error;
    }
  }

  const list: Tool = (worker, value, use) => {
    parse(WorkListPeersArgsSchema, value);
    const run = async () => {
      const { scope, snapshot } = await loadPeerContext(worker.environment, use);
      if (!snapshot || snapshot.peers.length === 0) {
        return { peers: [] };
      }
      const { turnId, launchId } = worker.environment.scope;
      const visiblePeers: Array<{
        readonly handle: string;
        readonly agentId: string;
        readonly runtime: string;
        readonly title: string | null;
        readonly activeTurn: boolean;
      }> = [];
      for (const peer of snapshot.peers) {
        const thread = await readVisiblePeerThread(scope, peer);
        if (!thread) continue;
        const turns = await listThreadTurnMetadata(scope, peer.threadId).catch((error: unknown) => {
          if (error instanceof StoreRecordNotFoundError) return null;
          throw error;
        });
        if (!turns) continue;
        visiblePeers.push({
          handle: peerHandleFor(turnId, launchId, snapshot.sandboxRuntimeId, peer.participantId),
          agentId: peer.agentId,
          runtime: peer.runtime,
          title: thread.name,
          activeTurn: turns.some((candidate) => !isSealedTurnTerminal(candidate.status)),
        });
      }
      return { peers: visiblePeers };
    };
    return { run, tooLong: resultTooLong };
  };

  const read: Tool = (worker, value, use) => {
    const { handle, cursor, limit } = parse(WorkReadPeerArgsSchema, value);
    const run = async () => {
      const { scope, snapshot } = await loadPeerContext(worker.environment, use);
      if (!snapshot) throw peerNotFound();
      const { turnId, launchId } = worker.environment.scope;
      const peer = snapshot.peers.find(
        (candidate) =>
          peerHandleFor(turnId, launchId, snapshot.sandboxRuntimeId, candidate.participantId) ===
          handle
      );
      if (!peer) throw peerNotFound();
      const thread = await readVisiblePeerThread(scope, peer);
      if (!thread) throw peerNotFound();
      const offset = Number(cursor);
      const turns = (
        await listThreadTurnMetadata(scope, peer.threadId).catch((error: unknown) => {
          if (error instanceof StoreRecordNotFoundError) throw peerNotFound();
          throw error;
        })
      ).toReversed();
      const items = (
        await listThreadItems(scope, peer.threadId).catch((error: unknown) => {
          if (error instanceof StoreRecordNotFoundError) throw peerNotFound();
          throw error;
        })
      )
        .filter((item) => PEER_VISIBLE_ITEM_TYPES.has(item.type))
        .toReversed();
      return {
        turns: turns.slice(offset, offset + limit).map((record) => {
          const { id, status, triggerActor, triggerSource, startedAt, completedAt } =
            ProductTurnSchema.parse({ ...record, items: [] });
          return { id, status, triggerActor, triggerSource, startedAt, completedAt };
        }),
        ...ListThreadItemsResponseSchema.parse({
          items: items.slice(offset, offset + limit),
          nextCursor:
            offset + limit < Math.max(turns.length, items.length) ? String(offset + limit) : null,
        }),
      };
    };
    return { run, tooLong: resultTooLong };
  };

  return { list, read };
}
