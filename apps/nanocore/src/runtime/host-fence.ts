import type { Http2Session } from 'node:http2';
import type { OperationOutput } from '@openkit/app-api-schemas';
import { HOST_FENCE_LIST_LIMIT } from '@openkit/app-api-schemas';
import { isSealedTurnTerminal, RequestIdSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { HOST_SILENCE_MS } from '../auth/nanohost-calls.js';
import { nanoHostConnectionAnswers } from '../auth/nanohost-physical-connections.js';
import {
  clearExactOwnedNanoHostCredentialSlot,
  readNanoHostCredentialSlotTokenId,
} from '../auth/nanohost-transport-sink.js';
import { evaluateNanoHostTransportTokenUsability } from '../auth/nanohost-transport-token.js';
import type { HostsCoreModule } from '../composition/hosts.js';
import type { CoreMode } from '../config/mode.js';
import {
  type AdmittedOperationContext,
  type OperationImplementations,
  publicOperationActor,
} from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import {
  listOpenExecutionSandboxesOffMain,
  type OpenExecutionSandboxMember,
  type OpenExecutionSandboxSummary,
  readSandboxCaptureStateOffMain,
} from '../storage/execution-turn-storage-ops.js';
import { getNanoHostTransportTokenOffMain } from '../storage/nanohost-transport-storage-ops.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { withNanoHostStore } from '../storage/worker-backend-session-storage-ops.js';
import { coreTarget, nanohostTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  type FenceRequest,
  type FenceRequestInput,
  type HostFenceFacts,
  hostFenceStorageOperations,
  settleHostFencesOffMain,
} from './host-fence-storage.js';
import { getTurnMetadata, workspaceHistory } from './work-history.js';
import { collectedWorkerOf } from './worker-turn-runner.js';

/*
 * Lets an administrator see what the end of a Host for good would end, and decide it.
 *
 * Core never takes this decision itself, because it cannot tell a machine that is gone from one that is
 * away (A-FLT-54). It refuses the decision for a Host that may still run.
 */

type FenceRead = OperationOutput<'nanohost.fence-read'>;
type Ends = FenceRead['ends'];
type TurnOnHost = Ends['turns']['items'][number];

const { ops } = hostFenceStorageOperations;

const SILENCE_MINUTES = HOST_SILENCE_MS / 60_000;
const WAY_OUT =
  'Switch that machine off first. If nobody can do that, end its Tokens with nanohost.decommission, or with credential.revoke when it is not the configured NanoHost, and wait.';

/** Entries with their number, because an answer names only some. */
const listOf = <Entry>(entries: readonly Entry[]) => ({
  count: entries.length,
  items: entries.slice(0, HOST_FENCE_LIST_LIMIT),
});

/** What Core knows of one Host, and whether it can be fenced now. */
interface Observation {
  readonly host: HostFenceFacts;
  readonly answer: FenceRead;
}

export function createHostFenceOperations(deps: {
  readonly dataRoot: string;
  readonly mode: CoreMode;
  readonly hosts: Pick<HostsCoreModule, 'sessionAuthority' | 'calls' | 'configured'>;
  /** Starts the release of the Sandboxes that the decision ended. */
  readonly releaseSandboxes: () => void;
}): Pick<OperationImplementations, 'nanohost.fence-read' | 'nanohost.fence'> {
  const { dataRoot, mode, hosts, releaseSandboxes } = deps;
  const { configured } = hosts;
  const client = () => getCoreStorageClient(dataRoot);

  function requireServerMode(): void {
    if (mode !== 'server')
      throw new OperationError(
        'nanohost_transport_admin_server_mode_required',
        'NanoHost transport administration is only available in server mode.',
        404
      );
  }

  async function readHost(hostId: string): Promise<HostFenceFacts> {
    const host = await client().read(nanohostTarget(dataRoot), ops.facts, {
      caller: CORE_CALLER,
      hostId,
    });
    if (host) return host;
    throw new OperationError('not_found', 'NanoCore has no record of this NanoHost.', 404);
  }

  /** Why nobody can fence this Host now, or null when it is possible. */
  async function refusalOf(
    hostId: string,
    { state, identityId, tokens }: HostFenceFacts
  ): Promise<FenceRead['refusal']> {
    if (state === 'Fenced')
      return { code: 'nanohost_fenced', message: 'This NanoHost is fenced already.' };
    if (state === 'Online' && configured?.identityId === hostId)
      return {
        code: 'nanohost_online',
        message: `This NanoHost works with NanoCore. ${WAY_OUT}`,
      };
    const connection = hosts.sessionAuthority.authoritativeConnection(identityId);
    if (connection && (await nanoHostConnectionAnswers(connection as Http2Session)))
      return {
        code: 'nanohost_connected',
        message: `This NanoHost has a connection to NanoCore that answers. ${WAY_OUT}`,
      };
    if (hosts.calls.of(tokens.map(({ tokenId }) => tokenId)).isRecent)
      return {
        code: 'nanohost_not_silent',
        message: `NanoCore heard from this NanoHost in the last ${SILENCE_MINUTES} minutes, so it may still run. ${WAY_OUT}`,
      };
    if (!hosts.calls.hasListened())
      return {
        code: 'nanohost_not_observed',
        message: `NanoCore started less than ${SILENCE_MINUTES} minutes ago and has to listen that long for the NanoHost first.`,
      };
    return null;
  }

  /** What a person should consider first: a Host that only lacks a Token can come back with all it has. */
  function noticeOf({ state, tokens }: HostFenceFacts): string | null {
    if (state === 'Fenced') return null;
    const [last] = tokens
      .filter(({ lastUsedAt }) => lastUsedAt !== null)
      .sort((a, b) => (a.lastUsedAt! < b.lastUsedAt! ? 1 : -1));
    const usability = last && evaluateNanoHostTransportTokenUsability(last);
    if (!usability || usability.usable) return null;
    if (usability.reason === 'revoked')
      return `The last Token of this NanoHost was withdrawn at ${last.revokedAt}, so NanoCore does not hear from the machine any more, and it may still run.`;
    const why = usability.reason === 'expired' ? `expired at ${last.expiresAt}` : 'was replaced';
    return `The last Token of this NanoHost ${why}, so the machine may still run with everything on it. To bring it back, issue a new Token and start openkit-nanohost.service on that machine.`;
  }

  /** Whether Core has the files of this Worker, or has them already where it can store them. */
  async function areFilesHere(
    sandbox: OpenExecutionSandboxSummary,
    member: OpenExecutionSandboxMember
  ): Promise<boolean> {
    const worker = collectedWorkerOf(sandbox, member);
    if (!worker) return false;
    const { workspaceId, storageRef, workSlot } = worker;
    try {
      const { capture } = await readSandboxCaptureStateOffMain(dataRoot, {
        ...{ workspaceId, storageRef, workSlot, worker },
      });
      const status = capture?.request.transfer?.lastStatus;
      return (
        capture?.isCommitted === true ||
        (status?.phase === 'succeeded' && FILES.has(String(status.result.outcome)))
      );
    } catch {
      // Nobody can read the Workspace, so nobody can say that it has the files.
      return false;
    }
  }

  async function isOpenTurn({ workspaceId, turnId }: TurnOnHost): Promise<boolean> {
    try {
      const scope = workspaceHistory(dataRoot, workspaceId, CORE_CALLER);
      return !isSealedTurnTerminal((await getTurnMetadata(scope, turnId)).status);
    } catch {
      return true;
    }
  }

  /** Counts the earlier Workers whose files are only in these storages. A Workspace can be unreadable. */
  async function readUncollected(
    storages: HostFenceFacts['storages']
  ): Promise<(storageRef: string) => number | null> {
    const counts = new Map<string, number>();
    for (const workspaceId of new Set(storages.map((storage) => storage.workspaceId))) {
      const storageRefs = storages
        .filter((storage) => storage.workspaceId === workspaceId)
        .map(({ storageRef }) => storageRef);
      try {
        const found = await client().read(
          await workspaceTarget(dataRoot, workspaceId, { access: 'read' }),
          ops.uncollected,
          { caller: CORE_CALLER, workspaceId, storageRefs }
        );
        for (const [storageRef, count] of Object.entries(found)) counts.set(storageRef, count);
      } catch {
        // The answer says that nobody knows.
      }
    }
    return (storageRef) => counts.get(storageRef) ?? null;
  }

  async function observe(hostId: string): Promise<Observation> {
    const host = await readHost(hostId);
    const refusal = await refusalOf(hostId, host);
    const { state, tokens, storages, hostRevision } = host;
    const open = (await listOpenExecutionSandboxesOffMain(dataRoot)).filter(
      ({ runtimeTargetId }) => runtimeTargetId === hostId
    );
    const turns = new Map<string, TurnOnHost>();
    const sandboxes: Ends['sandboxes']['items'] = [];
    for (const sandbox of open) {
      const filesNotCollected: TurnOnHost[] = [];
      for (const member of sandbox.members) {
        const { workspaceId, threadId, turnId } = member;
        const turn = { workspaceId, threadId, turnId };
        if (!turns.has(turnId) && (await isOpenTurn(turn))) turns.set(turnId, turn);
        if (member.requiresCollection && !(await areFilesHere(sandbox, member)))
          filesNotCollected.push(turn);
      }
      sandboxes.push({ sandboxId: sandbox.sandboxRuntimeId, filesNotCollected });
    }
    const ofThreads = storages.filter((storage) => storage.state !== 'purge-pending');
    const uncollectedIn = await readUncollected(ofThreads);
    const heardAt = [
      hosts.calls.of(tokens.map(({ tokenId }) => tokenId)).lastAt,
      ...tokens.map(({ lastUsedAt }) => lastUsedAt),
    ];
    const shown = {
      hostId,
      state: STATES[state],
      isConfigured: configured?.identityId === hostId,
      lastContactAt:
        heardAt
          .filter((at) => at !== null)
          .sort()
          .at(-1) ?? null,
      ends: {
        turns: [...turns.values()],
        sandboxes,
        threadStorages: ofThreads.map(({ storageRef, workspaceId, threadIds }) => ({
          ...{ storageRef, workspaceId, threadIds: [...threadIds] },
          workersWithUncollectedFiles: uncollectedIn(storageRef),
        })),
        storagesInRemoval: storages
          .filter((storage) => storage.state === 'purge-pending')
          .map(({ storageRef, workspaceId }) => ({ storageRef, workspaceId })),
        transportTokens: tokens.filter(({ status }) => status !== 'revoked').length,
      },
    };
    const { ends } = shown;
    return {
      host,
      answer: {
        ...shown,
        notice: noticeOf(host),
        refusal,
        // 52 bits of the digest, so that the number is exact in JSON.
        expectedRevision:
          Number.parseInt(sha256CanonicalJson({ hostRevision, shown }).slice(0, 13), 16) + 1,
        ends: {
          turns: listOf(ends.turns),
          sandboxes: listOf(ends.sandboxes),
          threadStorages: listOf(ends.threadStorages),
          storagesInRemoval: listOf(ends.storagesInRemoval),
          transportTokens: ends.transportTokens,
        },
      },
    };
  }

  /** Records what the administrator wants, when they saw what the Host has now. */
  async function openRequest(input: FenceRequestInput): Promise<FenceRequest> {
    const { hostId, expectedRevision } = input;
    // An earlier decision can lack its outcome. It belongs to the person who sent that request.
    await settleHostFencesOffMain(dataRoot, { hostId, notDoneBecause: null });
    const { host, answer } = await observe(hostId);
    if (answer.refusal) throw new OperationError(answer.refusal.code, answer.refusal.message, 409);
    if (answer.expectedRevision !== expectedRevision) throw changed();
    const { turns, sandboxes, threadStorages, storagesInRemoval, transportTokens } = answer.ends;
    const seen = {
      hostRevision: host.hostRevision,
      ends: {
        turns: turns.count,
        sandboxes: sandboxes.count,
        threadStorages: threadStorages.count,
        storagesInRemoval: storagesInRemoval.count,
        transportTokens,
      },
    };
    return (await client().write(coreTarget(dataRoot), ops.request, { ...input, seen })).value;
  }

  /** Carries out an open request. Each refusal is its outcome, so that no request stays open. */
  async function decide(input: FenceRequestInput, request: FenceRequest): Promise<FenceRequest> {
    const { hostId } = input;
    const host = await readHost(hostId);
    if (host.state !== 'Fenced') {
      try {
        const refusal = await refusalOf(hostId, host);
        if (refusal) throw new OperationError(refusal.code, refusal.message, 409);
        await client().write(nanohostTarget(dataRoot), ops.decide, {
          ...{ caller: CORE_CALLER, hostId, requestEventId: request.auditEventId },
        });
      } catch (error) {
        if (error instanceof OperationError)
          await settleHostFencesOffMain(dataRoot, {
            ...{ hostId, notDoneBecause: error.code, requestEventId: request.auditEventId },
          });
        // Nobody knows whether it is done. The Host works no more in this process, and the same request,
        // or the next start, finds out.
        else if (!(error instanceof ControlStoreWorkerError) || error.commit !== 'not-committed')
          hosts.sessionAuthority.fenceAuthoritative(host.identityId);
        throw error;
      }
    }
    await settleHostFencesOffMain(dataRoot, { hostId, notDoneBecause: null });
    return (await client().findReplay(coreTarget(dataRoot), ops.request, input))?.value ?? request;
  }

  /** Ends what this process and the disk still have of the Host. It can run again without harm. */
  async function endHost(identityId: string): Promise<void> {
    hosts.sessionAuthority.fenceAuthoritative(identityId);
    releaseSandboxes();
    for (const sink of Object.values(configured?.credentialSlots ?? {})) {
      const tokenId = readNanoHostCredentialSlotTokenId(sink);
      const token = tokenId && (await getNanoHostTransportTokenOffMain(dataRoot, tokenId));
      if (!token || token.ownerNanoHostIdentityId !== identityId) continue;
      clearExactOwnedNanoHostCredentialSlot(sink, token.tokenId);
      if (readNanoHostCredentialSlotTokenId(sink) !== null)
        throw new Error('A credential file of the NanoHost is still there.');
    }
  }

  return {
    'nanohost.fence-read': async ({ hostId }) => {
      requireServerMode();
      return withNanoHostStore(async () => (await observe(hostId)).answer);
    },

    'nanohost.fence': async ({ hostId, expectedRevision }, context) => {
      requireServerMode();
      const input = requestOf(hostId, expectedRevision, context);
      return withNanoHostStore(async () => {
        const earlier = await client().findReplay(coreTarget(dataRoot), ops.request, input);
        const known = earlier?.value ?? (await openRequest(input));
        const request = known.outcome ? known : await decide(input, known);
        const { outcome, ends } = request;
        if (outcome?.state !== 'succeeded')
          throw new OperationError(
            outcome?.code ?? 'recovery_required',
            'This request did not fence the NanoHost. Read nanohost.fence-read again and send a new request.',
            409
          );
        const { identityId } = await readHost(hostId);
        await endHost(identityId).catch((cause: unknown) => {
          throw new OperationError(
            'nanohost_credentials_not_cleared',
            'The NanoHost is fenced, but NanoCore could not remove its credential files. Repair the credential slots of the configuration and send the same request again.',
            500,
            { cause }
          );
        });
        const { auditEventId, at } = outcome;
        return { hostId, state: 'fenced' as const, fencedAt: at, auditEventId, ended: ends };
      });
    },
  };
}

/** The answers of a Host that name the files of a Worker, or tell that it left none. */
const FILES: ReadonlySet<string> = new Set(['candidate', 'empty', 'no_new_head']);

const STATES = { Online: 'online', Unreachable: 'unreachable', Fenced: 'fenced' } as const;

const changed = () =>
  new OperationError(
    'revision_conflict',
    'What this NanoHost has, or its last call, has changed. Read nanohost.fence-read again.',
    409
  );

function requestOf(
  hostId: string,
  expectedRevision: number,
  context: AdmittedOperationContext
): FenceRequestInput {
  const { selfMemoryAccess: _notAnAuthority, ...credential } = publicOperationActor(context);
  const requestId = RequestIdSchema.safeParse(context.publicRequestId);
  if (!requestId.success)
    throw new OperationError('invalid_request', 'Invalid operation input.', 400);
  return {
    credential,
    requestId: requestId.data,
    actor: context.actorRef,
    authentication: context.authentication ?? null,
    hostId,
    expectedRevision,
    seen: null,
  };
}
