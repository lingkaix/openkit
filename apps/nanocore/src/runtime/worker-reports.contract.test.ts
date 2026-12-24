// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  WORKER_OBSERVATION_CHUNK_MAX_BYTES,
  WORKER_OBSERVATION_CONTENT_MAX_BYTES,
} from '@openkit/worker-protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { shutdownAllCoreStorageClients } from '../storage/core-write-entry.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { readAcceptedWorkerFinalStatusOffMain } from '../storage/worker-control-storage-ops.js';
import { type Core, disposeCores, stopCaseCores } from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  type HostReply,
  openWorkers,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { crash, restart } from '../test-support/worker-files.js';
import { TURN_OBSERVATION_LIMITS } from './turn-observation-account.js';
import { listTurnObservations } from './turn-observations.js';
import { workspaceHistory } from './work-history.js';

afterEach(stopCaseCores);

/*
 * What Core does with the reports of a running Worker. The Worker keeps a report until it has the
 * answer, and sends the same report again when the answer got lost.
 */

let provider: ModelProvider;
let seed: WorkerSeed;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
});

afterAll(async () => {
  await shutdownAllCoreStorageClients();
  await disposeCores();
  await provider?.close();
});

/** Starts one Task whose Worker reports what the case tells it to. */
async function reporting() {
  const { workspaceId, owner } = seed.team;
  const { core, host } = await openWorkers(seed);
  host.worker = async () => {};
  const task = await startTask(core, workspaceId, owner);
  const worker = await workerTurn(host, task);
  await worker.start();
  const end = async () => {
    accepted(await worker.finish());
    return endOfTask(core, host, task, owner);
  };
  return { core, host, task, worker, end };
}

const digest = (bytes: Buffer) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const textOf = (bytes: number) => Buffer.from('observed '.repeat(bytes / 9 + 1)).subarray(0, bytes);

/** An observation, and the announcement of the content that belongs to it. */
const observed = (observationId: string, place: number, content: object) => ({
  type: 'observation.recorded',
  data: {
    ...{ observationId, sourceRef: 'source-1', sourceSequence: place },
    observedAt: '2026-12-24T00:00:00.000Z',
    fact: {
      ...{ kind: 'assistant', runtimeOriginRef: null, phase: 'completed' },
      ...{ messageRef: `message-${place}`, representation: 'snapshot' },
    },
    content: {
      ...{ state: 'expected', mediaType: 'text/plain', boundary: 'assistant-message' },
      ...content,
    },
  },
});

/** The reports by which a Worker sends one observation with all of its content. */
function observation(id: string, place: number, bytes: Buffer) {
  const size = WORKER_OBSERVATION_CHUNK_MAX_BYTES;
  const chunkCount = Math.ceil(bytes.byteLength / size);
  return [
    observed(id, place, { bytes: bytes.byteLength, sha256: digest(bytes), chunkCount }),
    ...Array.from({ length: chunkCount }, (_, chunkIndex) => {
      const byteOffset = chunkIndex * size;
      const data = bytes.subarray(byteOffset, byteOffset + size).toString('base64');
      return {
        type: 'observation.content.chunk',
        data: { observationId: id, chunkIndex, byteOffset, encoding: 'base64', data },
      };
    }),
  ];
}

/** Sends the last report of this Worker once more, byte for byte. */
const again = ({ sent, control }: WorkerTurn) => control(sent.at(-1)!.path, sent.at(-1)!.body);

/** Ends Core, and reads from its storage what it keeps of the observations of one Turn. */
async function keptOf(core: Core, { workspaceId, turnId }: WorkerTask) {
  await core.stop();
  const history = workspaceHistory(core.dataRoot, workspaceId, CORE_CALLER);
  const { observations, truncation } = (await listTurnObservations(history, turnId))!;
  const below = (id: string) => observations.filter(({ parent }) => parent === `worker:${id}`);
  return { observations, truncation, below };
}

const codeOf = ({ status, text }: HostReply) => ({ status, code: JSON.parse(text).code });

describe('what a Worker observes', () => {
  it('is kept once with its Turn, also when the Worker lost each answer', async () => {
    // A-STO-95, A-FLT-60
    const { core, task, worker, end } = await reporting();
    const content = textOf(WORKER_OBSERVATION_CHUNK_MAX_BYTES + 900);
    for (const report of observation('obs-0', 0, content)) {
      const first = await worker.report(report);
      accepted(first);
      expect(await again(worker)).toEqual(first);
    }
    expect((await end()).status).toBe('completed');

    const { observations, below } = await keptOf(core, task);
    expect(observations.filter(({ id }) => id === 'worker:obs-0')).toHaveLength(1);
    expect(below('obs-0').map(({ type }) => type)).toEqual([
      'capture.content',
      'capture.content',
      'capture.published',
    ]);
    const parts = below('obs-0').map(({ content }) => Buffer.from(content ?? '', 'base64'));
    expect(Buffer.concat(parts).equals(content)).toBe(true);
  });

  it('is left out as a whole when it shows a credential of the Worker, also across two reports', async () => {
    // A-STO-95
    const { core, task, worker, end } = await reporting();
    const size = WORKER_OBSERVATION_CHUNK_MAX_BYTES;
    // The credential begins in the first part and ends in the second.
    const content = Buffer.concat([
      textOf(size - 9),
      Buffer.from(worker.capabilityToken),
      textOf(900),
    ]);
    for (const report of observation('obs-0', 0, content)) accepted(await worker.report(report));
    expect((await end()).status).toBe('completed');

    const { below } = await keptOf(core, task);
    expect(below('obs-0').map(({ type, content }) => [type, content])).toEqual([
      ['capture.content', undefined],
      ['capture.unavailable', undefined],
    ]);
    const names = await readdir(core.dataRoot, { recursive: true, withFileTypes: true });
    const rest = content.subarray(size).toString('base64').slice(0, 64);
    for (const { parentPath, name } of names.filter((entry) => entry.isFile())) {
      const file = await readFile(join(parentPath, name));
      expect(file.includes(worker.capabilityToken), name).toBe(false);
      expect(file.includes(rest), name).toBe(false);
    }
  });

  it('is not kept when its Turn has no room left; the Worker hears it each time, and its Turn still completes', async () => {
    // A-FLT-60
    const { core, task, worker, end } = await reporting();
    const bytes = WORKER_OBSERVATION_CONTENT_MAX_BYTES;
    const announcement = {
      ...{ bytes, sha256: digest(Buffer.alloc(0)) },
      chunkCount: Math.ceil(bytes / WORKER_OBSERVATION_CHUNK_MAX_BYTES),
    };
    // Announced content takes its room at once.
    const last = TURN_OBSERVATION_LIMITS.bodies / bytes;
    for (let place = 0; place < last; place += 1) {
      const reply = await worker.report(observed(`obs-${place}`, place, announcement));
      accepted(reply);
      expect(JSON.parse(reply.text)).toMatchObject({ accepted: true });
    }
    const refused = await worker.report(observed(`obs-${last}`, last, announcement));
    accepted(refused);
    expect(JSON.parse(refused.text)).toMatchObject({
      ...{ accepted: false, diagnostics: [{ code: 'observation_limit_reached' }] },
    });
    expect(await again(worker)).toEqual(refused);
    expect((await end()).status).toBe('completed');

    const { observations, truncation } = await keptOf(core, task);
    const own = observations.filter(({ type }) => type === 'runtime.observed');
    expect(own.map(({ id }) => id)).toEqual(
      Array.from({ length: last }, (_, place) => `worker:obs-${place}`)
    );
    expect(truncation).toMatchObject({ omittedCount: 1 });
  });

  it('is not kept a second time under another number, neither the same nor something else', async () => {
    // A-FLT-60
    const { core, task, worker, end } = await reporting();
    const [report] = observation('obs-0', 0, textOf(90));
    const [other] = observation('obs-0', 1, textOf(90));
    accepted(await worker.report(report!));
    expect(codeOf(await worker.report(report!))).toEqual({
      ...{ status: 409, code: 'worker_observation_reported_twice' },
    });
    expect(codeOf(await worker.report(other!))).toEqual({ status: 409, code: 'conflict' });
    await end();

    const { observations } = await keptOf(core, task);
    const own = observations.filter(({ type }) => type === 'runtime.observed');
    expect(own).toMatchObject([{ id: 'worker:obs-0', payload: { sourceSequence: 0 } }]);
  });
});

describe('the end that a Worker reported', () => {
  it('stands after Core restarted: the same report gets its answer, and no other report changes it', async () => {
    // A-FLT-47
    const { core, host, task, worker, end } = await reporting();
    accepted(await worker.report(observation('obs-0', 0, textOf(90))[0]!));
    const observing = worker.sent.at(-1)!;
    expect((await end()).status).toBe('completed');
    const final = worker.sent.at(-1)!;
    const reportedBefore = new Date().toISOString();
    await crash({ core, host });

    const next = await restart(core);
    await host.connect();
    for (const { path, body } of [final, observing]) {
      const reply = await worker.control(path, body);
      accepted(reply);
      expect(JSON.parse(reply.text)).toMatchObject({ accepted: true });
    }
    const { sequence, body } = final.body;
    const failed = { ...final.body, body: { ...body, status: 'failed', stopReason: 'error' } };
    expect((await worker.control(final.path, failed)).status).toBe(409);
    // The credential of the Worker ended with its Turn, so it can report nothing new.
    const artifact = { title: 'Late', path: '/workspace/late.txt' };
    const late = { lineage: worker.lineage, sequence: 0, artifact };
    expect((await worker.control('artifacts', late)).status).toBe(403);
    expect((await endOfTask(next, host, task, seed.team.owner)).status).toBe('completed');

    await next.stop();
    const kept = await readAcceptedWorkerFinalStatusOffMain(core.dataRoot, final.body.lineage);
    expect(kept).toMatchObject({ status: 'completed', sequence });
    expect(kept!.acceptedAt < reportedBefore).toBe(true);
  });
});
