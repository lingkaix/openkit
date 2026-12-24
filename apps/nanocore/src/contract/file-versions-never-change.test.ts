// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  fixtureRoot,
  ok,
  type Reply,
  runningCore,
  startCore,
  stopCaseCores,
} from '../test-support/core-process.js';
import { contentDigest, downloadFile, importFile } from '../test-support/workspace-content.js';

afterEach(stopCaseCores);

let core: Core;
beforeEach(async () => {
  core = await runningCore(core);
});
let workspaceId: string;
let threadId: string;

beforeAll(async () => {
  core = await startCore({ dataRoot: join(await fixtureRoot(), 'data') });
  workspaceId = ok(await core.call('workspace.create', { name: 'Files' })).id;
  const thread = { workspaceId, name: 'Files', visibility: 'workspace' };
  threadId = ok(await core.call('thread.create', thread)).id;
});

afterAll(disposeCores);

async function crash(): Promise<void> {
  await core.kill();
  core = await startCore({ dataRoot: core.dataRoot });
}

async function importBytes(bytes: string): Promise<string> {
  return ok(await importFile(core, workspaceId, { title: 'Plan', bytes }, {})).artifactId;
}

/** Commits these bytes as the version after `expected`. */
function commit(artifactId: string, expected: number, bytes: string): Promise<Reply> {
  return core.request(
    `/api/app/operations/artifact.version-file-commit?${new URLSearchParams({
      workspaceId,
      threadId,
      artifactId,
      expectedArtifactVersion: String(expected),
      title: 'Plan',
      summary: 'null',
      mediaType: 'text/plain',
      byteLength: String(Buffer.byteLength(bytes)),
      contentDigest: contentDigest(bytes),
    })}`,
    {
      headers: {
        'content-type': 'application/octet-stream',
        'x-openkit-request-id': randomUUID(),
      },
      body: bytes,
    }
  );
}

/** The bytes of every version that the file has, in order. */
async function versions(artifactId: string): Promise<string[]> {
  const { items } = ok(await core.call('artifact.version-list', { workspaceId, artifactId }));
  const numbers = items
    .map(({ artifactVersion }: { artifactVersion: number }) => artifactVersion)
    .sort((left: number, right: number) => left - right);
  expect(numbers).toEqual(numbers.map((_: number, index: number) => index + 1));
  const bytes: string[] = [];
  for (const artifactVersion of numbers)
    bytes.push(
      String(ok(await downloadFile(core, { workspaceId, artifactId, artifactVersion }, {})))
    );
  return bytes;
}

describe('a version of a stored file', () => {
  it('keeps its exact bytes when later versions follow, also after a crash', async () => {
    // A-STO-11, A-STO-43
    const artifactId = await importBytes('First plan');
    ok(await commit(artifactId, 1, 'Second plan'));
    expect(await versions(artifactId)).toEqual(['First plan', 'Second plan']);
    await crash();
    expect(await versions(artifactId)).toEqual(['First plan', 'Second plan']);
  });

  it('is added once when two writers follow the same version, and never from an older one', async () => {
    // A-FLT-58, A-STO-43
    const artifactId = await importBytes('Common start');
    const texts = ['Left plan', 'Right plan'];
    const replies = await Promise.all(texts.map((text) => commit(artifactId, 1, text)));
    expect(replies.map(({ status }) => status).sort()).toEqual([201, 409]);
    const winner = texts[replies.findIndex(({ status }) => status === 201)]!;
    for (const restarted of [false, true]) {
      if (restarted) await crash();
      expect((await commit(artifactId, 1, 'Late plan')).status).toBe(409);
      expect(await versions(artifactId)).toEqual(['Common start', winner]);
    }
    ok(await commit(artifactId, 2, 'Next plan'));
  });

  it('is refused, not delivered, when its stored bytes changed', async () => {
    // A-FLT-58, A-STO-43
    const artifactId = await importBytes('Original plan 8812');
    let changed = 0;
    for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      if ((await readFile(path, 'latin1')) !== 'Original plan 8812') continue;
      await writeFile(path, 'Tampered plan 8812');
      changed += 1;
    }
    expect(changed).toBeGreaterThan(0);
    const reply = await downloadFile(core, { workspaceId, artifactId, artifactVersion: 1 }, {});
    expect(reply.raw).not.toContain('Tampered');
    expect(reply.status).toBeGreaterThanOrEqual(400);
  });
});
