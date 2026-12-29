import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from 'vitest';
import { workerPlaceStorageOperations } from '../runtime/worker-work-place.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { nanohostTarget } from '../storage/workspace-target.js';
import { type Core, type CoreStart, ok, startCore } from './core-process.js';
import { declareShutdownRejection, finishDeclaredShutdown } from './declared-shutdown.js';
import {
  completeTurn,
  type OutsideHost,
  openWorkers,
  startTask,
  type WorkerScript,
  type WorkerSeed,
  type WorkerTask,
  workerTurn,
} from './outside-host.js';

/** The changed files that a Worker of these cases leaves in its directory. */
export const ARCHIVE = Buffer.from(
  'OPENKIT_ARCHIVE_V1\nfile:report.md\ncontent:what the person asked for\n'
);
export const PATIENCE = { timeout: 45_000, interval: 100 };

/** Starts Core again on the Data Root of one that ended. */
export const restart = (core: Core, daysLater?: number) =>
  startCore({
    ...{ dataRoot: core.dataRoot, mode: 'server', identified: true },
    ...(daysLater ? { daysLater } : {}),
  });

/** The Sandboxes that still hold a place, as an administrator reads them. */
export async function heldSandboxes(core: Core, { team }: WorkerSeed) {
  const { session } = team.administrator;
  const { items } = ok(await core.call('administration.cleanup-read', {}, session));
  // biome-ignore lint/suspicious/noExplicitAny: The operation checked its own answer.
  return items.filter((item: any) => item.source === 'sandbox-runtime') as any[];
}

/** Waits until no Sandbox holds a place any more. */
export const released = (core: Core, seed: WorkerSeed) =>
  expect.poll(async () => (await heldSandboxes(core, seed)).length, PATIENCE).toBe(0);

/** What the Audit of the Workspace says about the files of its Workers, the oldest first. */
export async function fileRecords(core: Core, { team }: WorkerSeed) {
  const { workspaceId, owner } = team;
  const { auditEvents } = ok(
    await core.call('audit.workspace-list', { workspaceId }, owner.session)
  );
  interface Event {
    readonly action: string;
    readonly outcome: string;
    readonly turnId: string | null;
    readonly summary: string;
  }
  return (auditEvents as Event[])
    .filter(({ action }) => action.startsWith('files.capture.'))
    .map(({ action, outcome, turnId, summary }) => ({
      ...{ action, outcome, turnId },
      hasChanges: summary.includes('(candidate,'),
    }))
    .reverse();
}

/** How often Core took changed files of Workers. Each time their bytes have to be in the Data Root. */
export async function timesTaken(core: Core, seed: WorkerSeed): Promise<number> {
  const taken = (await fileRecords(core, seed)).filter(({ hasChanges }) => hasChanges).length;
  const names = await readdir(join(core.dataRoot, 'workspaces', seed.team.workspaceId), {
    recursive: true,
    withFileTypes: true,
  });
  const files = await Promise.all(
    names
      .filter((entry) => entry.isFile())
      .map(({ parentPath, name }) => readFile(join(parentPath, name)))
  );
  const isStored = files.some((bytes) => bytes.includes(ARCHIVE));
  if (isStored !== taken > 0)
    throw new Error(
      `Core says it took files ${taken} times, and their bytes are stored: ${isStored}.`
    );
  return taken;
}

export interface WorkWithFiles {
  readonly core: Core;
  readonly host: OutsideHost;
  readonly task: WorkerTask;
  /** Lets the Worker leave its files and do the rest of its work. */
  readonly begin: () => void;
}

/** Starts one Task whose Worker changes one file, and waits with that until the case begins it. */
export async function taskWithFiles(
  seed: WorkerSeed,
  work: WorkerScript = completeTurn,
  start?: Pick<CoreStart, 'shorterWaits'>
): Promise<WorkWithFiles> {
  const { core, host } = await openWorkers(seed, undefined, start);
  let begin = () => {};
  const mayWork = new Promise<void>((resolve) => {
    begin = resolve;
  });
  host.worker = async (turn) => {
    await mayWork;
    host.leave(turn, ARCHIVE);
    await work(turn);
  };
  const task = await startTask(core, seed.team.workspaceId, seed.team.owner);
  await workerTurn(host, task);
  return { core, host, task, begin };
}

/** The Worker is done and its files are stored, and the Host does not prove that the Sandbox is gone. */
export async function filesWithoutStop(seed: WorkerSeed): Promise<WorkWithFiles> {
  const work = await taskWithFiles(seed);
  const { core, host, begin } = work;
  host.stops = false;
  begin();
  await expect
    .poll(async () => (await heldSandboxes(core, seed))[0]?.state, PATIENCE)
    .toMatchObject({ lifecycleState: 'closing' });
  expect(await timesTaken(core, seed)).toBe(1);
  return work;
}

/**
 * Ends the process of Core once it has the conversation of the running Worker on record. Core stores
 * it only after the Harness heard that the Turn started. When Core ends before that, the next Worker
 * of the Thread starts in new storage, and nothing waits for the earlier one.
 */
export async function killWithConversationOnRecord(
  core: Core,
  { workspaceId, threadId }: WorkerTask
): Promise<void> {
  const { dataRoot } = core;
  const conversation = () =>
    getCoreStorageClient(dataRoot).read(
      nanohostTarget(dataRoot),
      workerPlaceStorageOperations.ops.readEarlierPlace,
      { workspaceId, threadId, caller: CORE_CALLER }
    );
  await expect.poll(conversation, PATIENCE).not.toBeNull();
  await core.kill();
  // Only now, because the connection of the case cannot close while Core still runs.
  // The killed Core intentionally left crashed WAL sidecars that the next start recovers.
  declareShutdownRejection(dataRoot);
  await finishDeclaredShutdown(dataRoot, [() => shutdownCoreStorageClient(dataRoot)]);
}

/** Ends the processes of Core and of its connection to the Host, without any shutdown work. */
export async function crash({ core, host }: Pick<WorkWithFiles, 'core' | 'host'>): Promise<void> {
  await core.kill();
  await host.disconnect();
}
