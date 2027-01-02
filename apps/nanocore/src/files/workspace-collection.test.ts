import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@openkit/protocol/digest';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { OperationError } from '../operation-error.js';
import {
  type CollectedWorker,
  readSandboxCaptureStateOffMain,
  recordSandboxReleaseHandoffOffMain,
  recordUnavailableFilesOffMain,
  type SandboxCaptureStateResult,
} from '../runtime/execution-turn-storage-ops.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import { filesSyncStorageOperations } from '../storage-operations/files.js';
import { EMPTY_DIRECTORY } from './workspace-collect-wire.js';
import { createWorkerFiles } from './workspace-collection.js';

vi.mock('../runtime/execution-turn-storage-ops.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../runtime/execution-turn-storage-ops.js')>();
  return {
    ...actual,
    readSandboxCaptureStateOffMain: vi.fn(),
    recordUnavailableFilesOffMain: vi.fn(),
    recordSandboxReleaseHandoffOffMain: vi.fn(),
  };
});

vi.mock('../storage/workspace-target.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/workspace-target.js')>();
  return {
    ...actual,
    workspaceTarget: vi.fn(),
  };
});

vi.mock('../storage/core-write-entry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../storage/core-write-entry.js')>();
  return {
    ...actual,
    getCoreStorageClient: vi.fn(),
  };
});

const WORKER: CollectedWorker = {
  runtimeTargetId: 'rt_11111111-1111-7111-8111-111111111111',
  workspaceId: 'ws_11111111-1111-7111-8111-111111111111',
  storageRef: 'wsstor_11111111-1111-7111-8111-111111111111',
  scopeDigest: `sha256:${'a'.repeat(64)}`,
  workSlot: 'th_11111111-1111-7111-8111-111111111111',
  attachmentGeneration: 1,
  sandboxRuntimeId: 'sbxi_11111111-1111-7111-8111-111111111111',
  sandboxBindingRef: 'sbb_11111111-1111-7111-8111-111111111111',
  launchId: 'launch_11111111-1111-7111-8111-111111111111',
  threadId: 'th_11111111-1111-7111-8111-111111111111',
  turnId: 'tu_11111111-1111-7111-8111-111111111111',
  packageSnapshotId: 'aep_11111111-1111-7111-8111-111111111111',
  attemptId: 'att_11111111-1111-7111-8111-111111111111',
};

const EMPTY_PAIR = EMPTY_DIRECTORY;
const HEAD_PAIR = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
const HANDOFF_STUB = {} as Awaited<ReturnType<typeof recordSandboxReleaseHandoffOffMain>>;

function makeState(options: {
  readonly workspaceLifecycleState: string | null;
  readonly transferPhase?: 'succeeded' | 'in_flight' | 'none';
  readonly stagingPath?: string;
}): SandboxCaptureStateResult {
  const { workspaceLifecycleState, transferPhase = 'succeeded', stagingPath } = options;
  const spec = {
    operation: 'collect' as const,
    mode: 'capture' as const,
    storageRef: WORKER.storageRef,
    scopeDigest: WORKER.scopeDigest,
    workSlot: WORKER.workSlot,
    attachmentGeneration: WORKER.attachmentGeneration,
    collectionId: 'col_11111111-1111-7111-8111-111111111111',
    acceptedBase: EMPTY_PAIR,
    lastCaptured: EMPTY_PAIR,
  };
  const transfer =
    transferPhase === 'none'
      ? null
      : ({
          objectId: 'obj_1',
          kind: 'transfer',
          spec,
          ...(transferPhase === 'succeeded' && stagingPath
            ? {
                settlementMeta: {
                  stagedCollect: {
                    stagingPath,
                    byteLength: 10,
                    sha256: `sha256:${sha256Hex('0123456789')}`,
                    head: HEAD_PAIR,
                    previousHead: EMPTY_PAIR,
                    acceptedBase: EMPTY_PAIR,
                    unstable: false,
                  },
                },
              }
            : {}),
          lastStatus:
            transferPhase === 'succeeded'
              ? {
                  phase: 'succeeded',
                  result: stagingPath
                    ? { outcome: 'candidate' }
                    : { outcome: 'no_new_head', unstable: false },
                }
              : { phase: 'pending', result: null },
        } as unknown as NonNullable<
          NonNullable<SandboxCaptureStateResult['capture']>['request']['transfer']
        >);
  return {
    cursor: { acceptedBase: EMPTY_PAIR, head: EMPTY_PAIR, acceptedCommit: null },
    workspaceLifecycleState,
    acceptedGeneration: 1,
    uncollected: [],
    capture: {
      collectionId: 'col_11111111-1111-7111-8111-111111111111',
      isCommitted: false,
      request: {
        transferId: 'tx_1',
        transfer,
        notBefore: null,
      },
    },
  };
}

describe('createWorkerFiles settle behavior for workspace_frozen vs archiving', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('keeps retrying when workspace_frozen occurs during a short backup freeze on an active Workspace, then publishes once unfrozen', async () => {
    const activeState = makeState({ workspaceLifecycleState: 'active' });
    vi.mocked(readSandboxCaptureStateOffMain).mockResolvedValue(activeState);
    let published = false;
    let publishedBeforeConfirm = false;
    const write = vi
      .fn()
      .mockRejectedValueOnce(
        new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409)
      )
      .mockImplementationOnce(async (target, op, payload) => {
        if (
          target?.dbKey === `workspace:${WORKER.workspaceId}` &&
          op === filesSyncStorageOperations.ops.capturePublish &&
          payload?.workspaceId === WORKER.workspaceId &&
          payload?.capture?.action === 'accept' &&
          payload?.capture?.result?.outcome === 'no_new_head'
        ) {
          published = true;
        }
        return { value: {} };
      });
    vi.mocked(getCoreStorageClient).mockReturnValue({ write } as unknown as ReturnType<
      typeof getCoreStorageClient
    >);
    vi.mocked(workspaceTarget).mockResolvedValue({
      dbKey: `workspace:${WORKER.workspaceId}`,
      dbPath: '/tmp/ws.sqlite',
      scope: 'workspace',
      generation: 1,
    });
    vi.mocked(recordUnavailableFilesOffMain).mockResolvedValue(undefined);
    vi.mocked(recordSandboxReleaseHandoffOffMain).mockImplementation(async () => {
      publishedBeforeConfirm = published;
      return HANDOFF_STUB;
    });

    const files = createWorkerFiles('/tmp/data-root', 60_000);
    const signal = new AbortController().signal;

    // Pass 1: temporary backup freeze on an active Workspace -> must keep retrying (canCollectLater: true).
    const first = await files.settle(WORKER, {
      askHost: null,
      mustEndNow: () => false,
      signal,
    });
    expect(first.canCollectLater).toBe(true);
    expect(first.problem?.message).toMatch(/Core tries it again/i);
    expect(published).toBe(false);
    expect(recordUnavailableFilesOffMain).not.toHaveBeenCalled();
    expect(recordSandboxReleaseHandoffOffMain).not.toHaveBeenCalled();

    // Pass 2: freeze ended -> publishes cleanly and confirms handoff.
    const second = await files.settle(WORKER, {
      askHost: null,
      mustEndNow: () => false,
      signal,
    });
    expect(second).toEqual({ problem: null, canCollectLater: false });
    expect(published).toBe(true);
    expect(publishedBeforeConfirm).toBe(true);
    expect(recordUnavailableFilesOffMain).not.toHaveBeenCalled();
    expect(recordSandboxReleaseHandoffOffMain).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'workspace_frozen from workspaceTarget',
      'workspaceTarget' as const,
      new OperationError('workspace_frozen', 'Workspace is temporarily frozen.', 409),
    ],
    [
      'precondition from storage worker',
      'storageWrite' as const,
      new ControlStoreWorkerError('precondition', 'not-committed'),
    ],
  ])(
    'stops collection at once when %s happens because the Workspace entered archiving mid-collect',
    async (_label, failurePoint, publishError) => {
      const dir = mkdtempSync(join(tmpdir(), 'openkit-archive-staging-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const stagingPath = join(dir, 'candidate.tar');
      writeFileSync(stagingPath, '0123456789');

      const activeState = makeState({ workspaceLifecycleState: 'active' });
      const archivingState = makeState({ workspaceLifecycleState: 'archiving', stagingPath });
      vi.mocked(readSandboxCaptureStateOffMain)
        .mockResolvedValueOnce(activeState)
        .mockResolvedValueOnce(archivingState);
      const write = vi.fn();
      if (failurePoint === 'workspaceTarget') {
        vi.mocked(workspaceTarget).mockRejectedValueOnce(publishError);
      } else {
        vi.mocked(workspaceTarget).mockResolvedValue({
          dbKey: `workspace:${WORKER.workspaceId}`,
          dbPath: '/tmp/ws.sqlite',
          scope: 'workspace',
          generation: 1,
        });
        write.mockRejectedValueOnce(publishError);
      }
      vi.mocked(getCoreStorageClient).mockReturnValue({ write } as unknown as ReturnType<
        typeof getCoreStorageClient
      >);
      vi.mocked(recordUnavailableFilesOffMain).mockResolvedValue(undefined);
      vi.mocked(recordSandboxReleaseHandoffOffMain).mockResolvedValue(HANDOFF_STUB);

      const files = createWorkerFiles('/tmp/data-root', 60_000);
      const result = await files.settle(WORKER, {
        askHost: null,
        mustEndNow: () => false,
        signal: new AbortController().signal,
      });
      expect(result.canCollectLater).toBe(false);
      expect(result.problem?.message).toMatch(/The Workspace is archiving/i);
      expect(recordUnavailableFilesOffMain).toHaveBeenCalledWith(
        '/tmp/data-root',
        { worker: WORKER, cause: 'files_not_stored', sandboxEnd: null },
        expect.any(AbortSignal)
      );
      expect(recordSandboxReleaseHandoffOffMain).toHaveBeenCalledTimes(1);
      expect(existsSync(stagingPath)).toBe(false);
    }
  );

  it('waits for Sandbox stop proof before recording unavailable when an archiving Workspace still has an open Host transfer', async () => {
    const archivingInFlight = makeState({
      workspaceLifecycleState: 'archiving',
      transferPhase: 'in_flight',
    });
    vi.mocked(readSandboxCaptureStateOffMain).mockResolvedValue(archivingInFlight);
    vi.mocked(recordUnavailableFilesOffMain).mockResolvedValue(undefined);
    vi.mocked(recordSandboxReleaseHandoffOffMain).mockResolvedValue(HANDOFF_STUB);

    const files = createWorkerFiles('/tmp/data-root', 60_000);
    const result = await files.settle(WORKER, {
      askHost: null,
      mustEndNow: () => false,
      signal: new AbortController().signal,
    });
    expect(result.canCollectLater).toBe(false);
    expect(result.problem?.message).toMatch(/The Workspace is archiving/i);
    expect(recordUnavailableFilesOffMain).not.toHaveBeenCalled();
    expect(recordSandboxReleaseHandoffOffMain).not.toHaveBeenCalled();
  });

  it('keeps the staged copy when recording unavailable files fails, and removes it only after the record is stored and confirmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'openkit-archive-staging-keep-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const stagingPath = join(dir, 'candidate.tar');
    writeFileSync(stagingPath, '0123456789');

    const archivingState = makeState({ workspaceLifecycleState: 'archiving', stagingPath });
    vi.mocked(readSandboxCaptureStateOffMain).mockResolvedValue(archivingState);
    vi.mocked(recordUnavailableFilesOffMain)
      .mockRejectedValueOnce(new ControlStoreWorkerError('busy', 'not-committed'))
      .mockResolvedValue(undefined);
    let stagedExistedDuringConfirm = false;
    vi.mocked(recordSandboxReleaseHandoffOffMain)
      .mockRejectedValueOnce(new ControlStoreWorkerError('busy', 'not-committed'))
      .mockImplementationOnce(async () => {
        stagedExistedDuringConfirm = existsSync(stagingPath);
        return HANDOFF_STUB;
      });

    const files = createWorkerFiles('/tmp/data-root', 60_000);
    const signal = new AbortController().signal;

    // Pass 1: store refuses the record -> staged copy stays intact on disk.
    await expect(
      files.settle(WORKER, { askHost: null, mustEndNow: () => false, signal })
    ).rejects.toThrow(ControlStoreWorkerError);
    expect(existsSync(stagingPath)).toBe(true);
    expect(recordSandboxReleaseHandoffOffMain).not.toHaveBeenCalled();

    // Pass 2: record is stored, but confirmation fails -> staged copy stays intact on disk.
    await expect(
      files.settle(WORKER, { askHost: null, mustEndNow: () => false, signal })
    ).rejects.toThrow(ControlStoreWorkerError);
    expect(existsSync(stagingPath)).toBe(true);
    expect(recordUnavailableFilesOffMain).toHaveBeenCalledTimes(2);
    expect(recordSandboxReleaseHandoffOffMain).toHaveBeenCalledTimes(1);

    // Pass 3: record is stored and confirmed -> staged copy is removed afterwards.
    const result = await files.settle(WORKER, {
      askHost: null,
      mustEndNow: () => false,
      signal,
    });
    expect(result.canCollectLater).toBe(false);
    expect(result.problem?.message).toMatch(/The Workspace is archiving/i);
    expect(recordUnavailableFilesOffMain).toHaveBeenCalledTimes(3);
    expect(recordSandboxReleaseHandoffOffMain).toHaveBeenCalledTimes(2);
    expect(stagedExistedDuringConfirm).toBe(true);
    expect(existsSync(stagingPath)).toBe(false);
  });
});
