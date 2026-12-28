import { access } from 'node:fs/promises';
import type { Item } from '@openkit/protocol';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { workerTurnCapturePaths } from '@openkit/worker-protocol';
import type { HostsCoreModule } from '../composition/hosts.js';
import { collectionBound, FILES_GONE } from '../files/workspace-collection.js';
import type { TurnEnding } from '../history/history-turns.js';
import { type AbsoluteMonotonicDeadline, remainingTimeMs } from '../storage/core-write-time.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import {
  admittedPolicyDigest,
  findAgentEnvironmentPackageSnapshotOffMain,
} from './aep-snapshot-store.js';
import {
  type CollectedWorker,
  readSandboxCaptureStateOffMain,
} from './execution-turn-storage-ops.js';
import type { createWorkerCheckValueReader, WorkerCheckValues } from './worker-check-values.js';
import {
  type RetainedWorkerFinalStatusReceipt,
  readAcceptedEventDigestsOffMain,
  readAcceptedWorkerFinalStatusOffMain,
  readRouteCredentialDigestsOffMain,
} from './worker-control-storage-ops.js';
import {
  collectTranscript,
  discardTranscript,
  exportTranscriptFile,
  keepTranscript,
  readKeptTranscript,
  type TranscriptExport,
  transcriptExportId,
  uncollectedTranscript,
} from './worker-transcript-collection.js';
import { readWorkerLeavings, type WorkerTranscriptCheck } from './worker-transcript-evidence.js';
import type { TranscriptSubject } from './worker-transcript-reading.js';
import {
  CREDENTIAL_WITHDRAWN,
  endOfReportedTurn,
  gatewayProblem,
  type TurnProblem,
} from './worker-turn-end.js';

/*
 * The Turns whose Worker reported its end to an earlier Core, which was lost before it ended them.
 *
 * The report stays the end of the Turn, and the Worker never runs again. Core gets the answer from where
 * it still is: from its own evidence, or from the Sandbox while that is held. The Turn stays open for that
 * no longer than its files may take, and not longer than its Host lives. What is gone is named then.
 */

/** A Worker by its launch. */
interface ReportedWorker {
  readonly workspaceId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly attemptId: string;
  readonly launchId: string;
  readonly packageSnapshotId: string;
  readonly requestId: string | null;
}

interface ReportedTurn {
  readonly worker: ReportedWorker;
  readonly report: RetainedWorkerFinalStatusReceipt;
  /** Whether a person had asked the Turn to stop. */
  readonly isStopped: boolean;
  /** Where the Worker wrote about its Turn, or null when nobody can read its package any more. */
  readonly directory: string | null;
  readonly policyDigest: string | null;
  /** How long Core may still ask the Host for the answer. It is unset until the Host is there. */
  bound: { readonly bound: AbsoluteMonotonicDeadline; requestsLeft: number } | null;
  answer: {
    readonly items: readonly Item[];
    readonly transcript: WorkerTranscriptCheck;
    readonly problem: TurnProblem | null;
    /** Whether Core can look for the credentials of the Worker no more, because one of them ended. */
    readonly isCredentialGone: boolean;
  } | null;
}

/** What a Sandbox can still give of its Worker. */
export interface ReportedSandbox {
  readonly worker: CollectedWorker;
  /** Whether what the Worker wrote is still mounted. */
  readonly isHeld: boolean;
  readonly isHostReady: () => boolean;
  readonly workerDoneAt: string | null;
}

export interface ReportedTurns {
  readonly has: (turnId: string) => boolean;
  /** The Turns that wait for their end. */
  readonly turnIds: () => readonly string[];
  /** Keeps a Turn open when the report of its Worker is stored, and tells whether it is. */
  keep(worker: ReportedWorker, isStopped: boolean, signal: AbortSignal): Promise<boolean>;
  /** Forgets a Turn that ended in another way. */
  forget(turnId: string): void;
  /** Gets the answer of a Worker. Returns false while a later look can still get it. */
  settleAnswer(
    turnId: string,
    sandbox: ReportedSandbox | null,
    options: { readonly mustEndNow: () => boolean; readonly signal: AbortSignal }
  ): Promise<boolean>;
  /** Ends a Turn whose answer is settled. */
  end(turnId: string, filesProblem: TurnProblem | null, signal: AbortSignal): Promise<void>;
}

/** How long Core waits in one look for one file. The request stays with the Host after that. */
const REQUEST_MS = 30_000;

const ANSWER_GONE = {
  code: 'worker_answer_unavailable',
  message:
    'The Worker ended its work, but OpenKit was interrupted before it had the answer of the Worker, and the Sandbox that had it is gone.',
} as const;
const NOT_CHECKABLE = {
  code: 'worker_answer_unavailable',
  message:
    'The Worker ended its work, but OpenKit does not show its answer. OpenKit can no longer read a credential that the Worker had, for example because its secret was revoked or its grant ended, so it cannot look for it in the answer.',
} as const;
const NOT_CHECKED = {
  code: 'worker_answer_unavailable',
  message:
    'The Worker ended its work, but OpenKit does not show its answer. The Vault did not open in time, so OpenKit could not look for the credentials of the Worker in the answer.',
} as const;

export function createReportedTurns(deps: {
  readonly dataRoot: string;
  readonly hosts: HostsCoreModule;
  readonly readCheckValues: ReturnType<typeof createWorkerCheckValueReader>;
  /** How long Core tries to get what a Worker left, after the Worker was done. */
  readonly collectMs: number;
  readonly endTurn: (workspaceId: string, turnId: string, ending: TurnEnding) => Promise<void>;
}): ReportedTurns {
  const { dataRoot, hosts, readCheckValues, collectMs, endTurn } = deps;
  const turns = new Map<string, ReportedTurn>();

  async function readPackage({ workspaceId, launchId, packageSnapshotId }: ReportedWorker) {
    try {
      const { dbPath: databasePath } = await workspaceTarget(dataRoot, workspaceId, {
        access: 'read',
      });
      const stored = await findAgentEnvironmentPackageSnapshotOffMain(
        { workspaceId, databasePath },
        { launchId, snapshotId: packageSnapshotId }
      );
      return stored?.retainedSnapshot ?? null;
    } catch (error) {
      logRedactedErrorCause('worker_package_unreadable', error, { launchId });
      return null;
    }
  }

  async function readSubject(
    { worker, report }: ReportedTurn,
    signal: AbortSignal
  ): Promise<TranscriptSubject> {
    const { workspaceId, threadId, turnId, launchId, packageSnapshotId, requestId } = worker;
    const { sequence, status, acceptedAt, diagnostics } = report;
    return {
      turn: { id: turnId, owner: { kind: 'workspace', workspaceId }, threadId },
      ...{ launchId, packageSnapshotId, requestId: requestId ?? '' },
      liveEvents: await readAcceptedEventDigestsOffMain(dataRoot, lineageOf(worker), signal),
      finalStatus: {
        ...{ sequence, status, acceptedAt },
        isLiveIncomplete: diagnostics?.transcript === 'incomplete',
      },
    };
  }

  const identityOf = ({ worker, policyDigest }: ReportedTurn) => {
    const { launchId, packageSnapshotId } = worker;
    return { launchId, packageSnapshotId, policyDigest };
  };

  /** Settles that the answer does not come. */
  function giveUp(
    turn: ReportedTurn,
    reason: string,
    problem: TurnProblem,
    isCredentialGone = false
  ): true {
    const files = uncollectedTranscript('failed', reason);
    const transcript = { ...identityOf(turn), files, problem };
    turn.answer = { items: [], transcript, problem, isCredentialGone };
    return true;
  }

  /**
   * Asks the Host for one file. The first request has the name that the earlier Core gave it, so what
   * that Core already got is found again. A request that failed, or whose copy is gone, gives nothing any
   * more, so the next name follows from it.
   */
  async function askForFile(
    worker: ReportedWorker,
    { sandboxRuntimeId, runtimeTargetId }: CollectedWorker,
    file: Pick<TranscriptExport, 'relativePath' | 'presence'>,
    signal: AbortSignal
  ): Promise<Readonly<Record<string, unknown>>> {
    const { objectExchange } = hosts;
    for (let after: string | null = null; ; ) {
      const transfer: TranscriptExport = {
        ...worker,
        sandboxRuntimeId,
        runtimeTargetId,
        ...file,
        after,
        signal,
      };
      const requestId = transcriptExportId(transfer);
      const known = await objectExchange.readTransferObjectStatus(requestId, runtimeTargetId);
      const isOver = known?.lastStatus != null && OVER.has(known.lastStatus.phase);
      try {
        const result = await exportTranscriptFile(objectExchange, transfer);
        if (!isOver || (await isHere(result.stagingPath))) return result;
      } catch (error) {
        signal.throwIfAborted();
        if (!isOver) throw error;
      }
      after = requestId;
    }
  }

  /** Reads the values to look for in the answer: null when one of them is gone, and it fails for now. */
  async function readCredentials(worker: CollectedWorker, signal: AbortSignal) {
    const { workspaceId, storageRef, workSlot } = worker;
    const place = { workspaceId, storageRef, workSlot, worker };
    const { uncollected } = await readSandboxCaptureStateOffMain(dataRoot, place, signal);
    return readCheckValues(worker, uncollected, signal);
  }

  /** Asks the Host once for the answer. */
  async function askForAnswer(
    turn: ReportedTurn,
    directory: string,
    place: CollectedWorker,
    signal: AbortSignal
  ): Promise<
    | { readonly kind: 'got'; readonly transcript: Awaited<ReturnType<typeof collectTranscript>> }
    | { readonly kind: 'credential-gone' }
    | { readonly kind: 'not-now'; readonly reason: string; readonly problem: TurnProblem }
  > {
    let credentials: WorkerCheckValues | null;
    let routes: readonly string[];
    try {
      credentials = await readCredentials(place, signal);
      routes = await readRouteCredentialDigestsOffMain(dataRoot, lineageOf(turn.worker), signal);
    } catch (error) {
      signal.throwIfAborted();
      logRedactedErrorCause('worker_answer_not_checked', error, { turnId: turn.worker.turnId });
      return { kind: 'not-now', reason: 'credentials_not_readable', problem: NOT_CHECKED };
    }
    if (!credentials) return { kind: 'credential-gone' };
    const transcript = await collectTranscript(
      (name, presence) =>
        askForFile(
          turn.worker,
          place,
          { relativePath: `${directory}/${name}`, presence },
          AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)])
        ),
      { secrets: credentials.runtimeEnv, digests: [...credentials.loopbackDigests, ...routes] },
      await readSubject(turn, signal)
    );
    signal.throwIfAborted();
    return { kind: 'got', transcript };
  }

  return {
    has: (turnId) => turns.has(turnId),
    turnIds: () => [...turns.keys()],
    forget: (turnId) => void turns.delete(turnId),

    async keep(worker, isStopped, signal) {
      const report = await readAcceptedWorkerFinalStatusOffMain(
        dataRoot,
        lineageOf(worker),
        signal
      );
      if (!report) return false;
      const environmentPackage = await readPackage(worker);
      const runtime = environmentPackage?.control.adapter?.targetRuntime;
      const { threadId, turnId } = worker;
      turns.set(turnId, {
        ...{ worker, report, isStopped },
        directory: runtime
          ? workerTurnCapturePaths(threadId, runtime, turnId).root.slice('/openkit/threads/'.length)
          : null,
        policyDigest: environmentPackage && admittedPolicyDigest(environmentPackage),
        ...{ bound: null, answer: null },
      });
      return true;
    },

    async settleAnswer(turnId, sandbox, { mustEndNow, signal }) {
      const turn = turns.get(turnId);
      if (!turn || turn.answer) return true;
      const { worker, directory } = turn;
      const { files } = await readWorkerLeavings(dataRoot, worker, signal);
      // An earlier Core checked what it kept. The Worker can have written no answer, and only its
      // Sandbox tells that.
      if (files.length === 2 || (files.length > 0 && !sandbox?.isHeld)) {
        const subject = await readSubject(turn, signal);
        const kept = await readKeptTranscript(dataRoot, worker, files, subject, signal);
        const problem = kept.problem ?? (files.length === 2 ? null : ANSWER_GONE);
        const transcript = { ...identityOf(turn), files: kept.files, problem };
        turn.answer = { items: kept.messages, transcript, problem, isCredentialGone: false };
        return true;
      }
      if (!sandbox?.isHeld || !directory) return giveUp(turn, 'sandbox_ended', ANSWER_GONE);
      if (!sandbox.isHostReady()) return false;
      turn.bound ??= collectionBound(collectMs, sandbox.workerDoneAt);
      turn.bound.requestsLeft -= 1;
      const asked = await askForAnswer(turn, directory, sandbox.worker, signal);
      if (asked.kind === 'credential-gone')
        return giveUp(turn, 'credentials_not_readable', NOT_CHECKABLE, true);
      const isLast =
        remainingTimeMs(turn.bound.bound) <= 0 ||
        turn.bound.requestsLeft <= 0 ||
        turn.isStopped ||
        mustEndNow();
      if (asked.kind === 'not-now') return isLast && giveUp(turn, asked.reason, asked.problem);
      const { files: arrived, messages, problem } = asked.transcript;
      if (!isLast && arrived.some(({ file }) => file.state === 'failed')) {
        await discardTranscript(arrived);
        return false;
      }
      const transcript = await keepTranscript(
        dataRoot,
        worker,
        { ...identityOf(turn), problem },
        arrived,
        signal
      );
      turn.answer = { items: messages, transcript, problem, isCredentialGone: false };
      return true;
    },

    async end(turnId, filesProblem, signal) {
      const turn = turns.get(turnId);
      if (!turn?.answer) return;
      const { worker, report, isStopped, answer } = turn;
      const { launchId, packageSnapshotId, requestId } = worker;
      const { areFilesMissing } = await readWorkerLeavings(dataRoot, worker, signal);
      const { outcome, error } = endOfReportedTurn({
        ...{ report, isStopped },
        credentialEnd: answer.isCredentialGone && !isStopped ? CREDENTIAL_WITHDRAWN : null,
        gatewayProblem: await gatewayProblem(dataRoot, worker),
        answerProblem: answer.problem,
        filesProblem: filesProblem ?? (areFilesMissing ? FILES_GONE : null),
      });
      await endTurn(worker.workspaceId, turnId, {
        outcome,
        completedAt: new Date().toISOString(),
        ...(error ? { error } : {}),
        ...(answer.items.length > 0 ? { items: answer.items } : {}),
        ...{ transcript: answer.transcript, packageSnapshotId, launchId },
        ...(requestId ? { requestId } : {}),
      });
      turns.delete(turnId);
    },
  };
}

/** The states after which a request to the Host gives nothing new. */
const OVER: ReadonlySet<string> = new Set(['succeeded', 'failed', 'unknown', 'absent']);

const isHere = async (path: unknown): Promise<boolean> =>
  typeof path !== 'string' ||
  access(path).then(
    () => true,
    () => false
  );

const lineageOf = (worker: ReportedWorker) => {
  const { workspaceId, threadId, turnId, launchId, packageSnapshotId, requestId } = worker;
  return { workspaceId, threadId, turnId, launchId, packageSnapshotId, requestId };
};
