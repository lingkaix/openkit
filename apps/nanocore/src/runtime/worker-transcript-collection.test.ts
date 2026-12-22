import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { collectTranscript, transcriptGap } from './worker-transcript-collection.js';

it('tells a failed transfer of an optional file from a file that does not exist', async () => {
  const absent = await collectTranscript('items.jsonl', [], async () => ({ state: 'absent' }));
  expect(transcriptGap([absent])).toBeNull();
  const failed = await collectTranscript('items.jsonl', [], async () => {
    throw new Error('The connection of the Host ended.');
  });
  expect(failed.file).toMatchObject({ state: 'failed', reason: 'transfer_failed' });
  expect(transcriptGap([failed])).toMatchObject({ code: 'worker_transcript_transfer_failed' });

  const directory = mkdtempSync(join(tmpdir(), 'openkit-transcript-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const stagingPath = join(directory, 'file');
  writeFileSync(stagingPath, '');
  const empty = await collectTranscript('items.jsonl', [], async () => ({ stagingPath }));
  expect(empty).toMatchObject({ text: '', file: { state: 'delivered', byteLength: 0 } });
});
