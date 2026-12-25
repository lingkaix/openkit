import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { canonicalJsonText } from '@openkit/protocol';
import { sha256Hex } from '@openkit/protocol/digest';
import { expect, it, onTestFinished, vi } from 'vitest';
import { contentMount } from '../storage/content-body.js';
import {
  fileWorkerReadWorkerTranscript,
  shutdownFileWorker,
} from '../storage/file-worker-client.js';

vi.mock('../storage/file-worker-client.js', { spy: true });

import {
  readKeptTranscript,
  readTransferredTranscript,
  type TransferredTranscript,
  transferTranscript,
} from './worker-transcript-collection.js';
import { transcriptDirectory } from './worker-transcript-evidence.js';

const LINEAGE = {
  workspaceId: 'ws_11111111-1111-7111-8111-111111111111',
  threadId: 'th_11111111-1111-7111-8111-111111111111',
  turnId: 'tu_11111111-1111-7111-8111-111111111111',
  launchId: 'launch_11111111-1111-7111-8111-111111111111',
  packageSnapshotId: 'aep_11111111-1111-7111-8111-111111111111',
  requestId: 'req_11111111-1111-7111-8111-111111111111',
};
const AT = '2026-12-23T12:00:00.000Z';

const record = (sequence: number, content: Record<string, unknown>) =>
  canonicalJsonText({ schemaVersion: 1, lineage: LINEAGE, sequence, ...content });
const delta = (sequence: number, text: string) =>
  record(sequence, { kind: 'event', event: { type: 'item.delta', data: { text } } });
const completed = (sequence: number) =>
  record(sequence, {
    kind: 'event',
    event: {
      type: 'turn.completed',
      data: { evidenceManifestDigests: {}, status: 'completed', stopReason: 'end_turn' },
    },
  });
const answer = (sequence: number, text: string) =>
  record(sequence, {
    kind: 'item',
    item: { type: 'assistant-message', status: 'completed', text },
  });

const subject = (live: readonly string[], last: number) => ({
  turn: {
    id: LINEAGE.turnId,
    owner: { kind: 'workspace', workspaceId: LINEAGE.workspaceId } as const,
    threadId: LINEAGE.threadId,
  },
  launchId: LINEAGE.launchId,
  packageSnapshotId: LINEAGE.packageSnapshotId,
  requestId: LINEAGE.requestId,
  liveEvents: live.map((text, index) => `${index + 1} ${sha256Hex(text)}`).join('\n'),
  finalStatus: { sequence: last, status: 'completed', acceptedAt: AT, isLiveIncomplete: false },
});

const absent = (name: TransferredTranscript['name']) =>
  transferTranscript(name, async () => ({ state: 'absent' }));

/** A transcript file that arrived with these bytes. */
function arrived(name: TransferredTranscript['name'], content: string | Buffer) {
  const directory = mkdtempSync(join(tmpdir(), 'openkit-transcript-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const stagingPath = join(directory, 'file');
  writeFileSync(stagingPath, content);
  return transferTranscript(name, async () => ({ stagingPath }));
}

it('tells a failed transfer of an optional file from a file that does not exist', async () => {
  const events = await arrived('events.jsonl', completed(1));
  const read = (items: TransferredTranscript) =>
    readTransferredTranscript({ events, items }, { secrets: [] }, subject([completed(1)], 1));
  expect(await read(await absent('items.jsonl'))).toMatchObject({ messages: [], problem: null });

  const failed = await transferTranscript('items.jsonl', async () => {
    throw new Error('The connection of the Host ended.');
  });
  expect(await read(failed)).toMatchObject({
    files: [
      { file: { state: 'delivered' } },
      { file: { state: 'failed', reason: 'transfer_failed' } },
    ],
    problem: { code: 'worker_transcript_transfer_failed' },
  });
  expect(await read(await arrived('items.jsonl', ''))).toMatchObject({
    files: [{}, { file: { state: 'delivered', byteLength: 0 } }],
    problem: null,
  });
});

it.each(['events.jsonl', 'items.jsonl'] as const)(
  'keeps the other file when %s cannot be read',
  async (name) => {
    const events = await arrived('events.jsonl', completed(1));
    const items = await arrived('items.jsonl', answer(1, 'It is done.'));
    rmSync((name === 'events.jsonl' ? events : items).stagingPath!);
    const read = await readTransferredTranscript(
      { events, items },
      { secrets: [] },
      subject([completed(1)], 1)
    );
    const states = read.files.map(({ file }) => [file.name, file.state, file.reason]);
    expect(states).toEqual(
      [events, items].map((file) =>
        file.name === name ? [name, 'failed', 'not_read'] : [file.name, 'delivered', null]
      )
    );
    expect(read.messages).toHaveLength(name === 'events.jsonl' ? 1 : 0);
    expect(read.problem).toMatchObject({ code: 'worker_transcript_transfer_failed' });
  }
);

/** The transcript of a Worker as an earlier Core kept it, and the place where it lives. */
function seedKeptTranscript() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-transcript-'));
  onTestFinished(() => rmSync(dataRoot, { recursive: true, force: true }));
  const { workspaceId, packageSnapshotId } = LINEAGE;
  const { root } = contentMount(dataRoot, { kind: 'workspace', workspaceId });
  const directory = transcriptDirectory(root, packageSnapshotId);
  mkdirSync(directory, { recursive: true });
  const bodies = {
    'events.jsonl': completed(1),
    'items.jsonl': answer(1, 'It is done.'),
  };
  const files = (['events.jsonl', 'items.jsonl'] as const).map((name) => {
    writeFileSync(join(directory, name), bodies[name]);
    return { name, contentDigest: `sha256:${sha256Hex(bodies[name])}` };
  });
  const read = (signal = new AbortController().signal) =>
    readKeptTranscript(dataRoot, LINEAGE, files, subject([completed(1)], 1), signal);
  return { dataRoot, directory, files, read };
}

/** The transcript of a Worker as an earlier Core kept it, and one read of it. */
function keptTranscript() {
  return seedKeptTranscript().read();
}

it('reads a kept answer again when its look ended with the file worker', async () => {
  const read = keptTranscript();
  await shutdownFileWorker();
  expect(await read).toMatchObject({ messages: [{ text: 'It is done.' }], problem: null });
});

it('says that a kept answer was not read when each look ends with the file worker', async () => {
  let isOver = false;
  const read = keptTranscript().finally(() => {
    isOver = true;
  });
  while (!isOver) {
    await shutdownFileWorker();
    await pause(5);
  }
  const result = await read;
  expect(result).toMatchObject({
    files: [{ byteLength: null }, { byteLength: null }],
    messages: [],
    problem: { code: 'worker_transcript_unreadable' },
  });
  expect(result.problem?.message).not.toMatch(/did not arrive/i);
}, 30_000);

it('says that a missing kept file could not be read without claiming it did not arrive', async () => {
  const { directory, read } = seedKeptTranscript();
  rmSync(join(directory, 'events.jsonl'));
  const reader = vi.mocked(fileWorkerReadWorkerTranscript);
  reader.mockClear();
  const result = await read();
  expect(reader).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    files: [{ name: 'events.jsonl', byteLength: null }, { name: 'items.jsonl' }],
    messages: [],
    problem: { code: 'worker_transcript_unreadable' },
  });
  expect(result.problem?.message).not.toMatch(/did not arrive/i);
});

it('looks again at a kept transcript after an ordinary read error and logs the error code without a path', async () => {
  const { dataRoot, read } = seedKeptTranscript();
  const reader = vi.mocked(fileWorkerReadWorkerTranscript);
  reader.mockClear();
  reader.mockResolvedValueOnce({
    events: { readFailure: 'EMFILE' },
    items: null,
    messages: [],
    problem: null,
  });
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => errors.mockRestore());

  const result = await read();
  expect(result).toMatchObject({ messages: [{ text: 'It is done.' }], problem: null });
  expect(reader).toHaveBeenCalledTimes(2);
  const logged = errors.mock.calls.filter(([event]) => event === 'worker_transcript_not_read');
  expect(logged).toHaveLength(1);
  const serialized = JSON.stringify(logged[0]);
  expect(serialized).toContain('EMFILE');
  expect(serialized).not.toContain(dataRoot);
});

it('keeps a credential out of the answer, and does not take bytes that are no text for text', async () => {
  const events = await arrived('events.jsonl', completed(1));
  const items = await arrived('items.jsonl', answer(1, 'The key is open-sesame.'));
  const secrets = ['open-sesame'];
  const read = await readTransferredTranscript({ events, items }, { secrets }, subject([], 1));
  expect(read.messages).toMatchObject([{ text: 'The key is [credential].' }]);
  expect(read.files[1]!.file).toMatchObject({
    state: 'withheld',
    reason: 'contains_credential',
  });

  const bytes = Buffer.concat([Buffer.from(`${completed(1)}\n`), Buffer.from([0xff, 0xfe])]);
  const broken = await arrived('events.jsonl', bytes);
  const found = await readTransferredTranscript(
    { events: broken, items },
    { secrets: [] },
    subject([], 1)
  );
  expect(found.problem).toMatchObject({ code: 'worker_transcript_invalid' });
  expect(found.files[0]!.file).toMatchObject({
    state: 'delivered',
    contentDigest: `sha256:${sha256Hex(bytes)}`,
    byteLength: bytes.byteLength,
  });
});

it('reads a transcript of many megabytes while other work still gets turns', async () => {
  const live = Array.from({ length: 30_000 }, (_, index) => delta(index + 1, 'x'.repeat(600)));
  const last = live.length + 1;
  const events = await arrived('events.jsonl', [...live, completed(last)].join('\n'));
  const items = await arrived('items.jsonl', answer(1, 'Done.'));
  const about = subject(live, last);
  const turns: number[] = [];
  let reading = true;
  const others = (async () => {
    while (reading) {
      const from = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 2));
      turns.push(performance.now() - from - 2);
    }
  })();
  let read: Awaited<ReturnType<typeof readTransferredTranscript>>;
  try {
    read = await readTransferredTranscript({ events, items }, { secrets: ['open-sesame'] }, about);
  } finally {
    reading = false;
    await others;
  }
  expect(read).toMatchObject({ messages: [{ text: 'Done.' }], problem: null });
  expect(read.files[0]!.file.byteLength).toBeGreaterThan(20 * 1024 * 1024);
  expect(turns.length).toBeGreaterThan(20);

  // One event that Core did not take while the Worker ran is found among all the others.
  const other = subject(live.with(20_000, delta(20_001, 'another text')), last);
  const changed = await readTransferredTranscript({ events, items }, { secrets: [] }, other);
  expect(changed.problem).toMatchObject({ code: 'worker_transcript_conflict' });
}, 60_000);
