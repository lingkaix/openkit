// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  type RetrievalDocument,
  type RetrievalScope,
  RetrievalService,
  RetrievalServiceError,
  retrievalExecutable,
} from './retrieval-service.js';

const TEST_TIMEOUT_MS = 30_000;
const RPC_TIMEOUT_MS = 250;
const POLL_INTERVAL_MS = 5;
const PROCESS_OBSERVATION_MS = 5_000;
const LARGE_SOURCE_BYTES = 32 * 1024 * 1024;
let selectedKernelExecutable: string | undefined;

const testRoots: string[] = [];
const services: RetrievalService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  for (const root of testRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== 'linux')('NanoCore retrieval service supervision', () => {
  it(
    'round trips a source-owned retained representation without opening its binary original',
    async () => {
      const fixture = createFixture();
      const service = await createService(fixture, 10_000);
      const text = 'page one\nneedle on page two\n';
      writeFileSync(join(fixture.sourcesRoot, 'representation.txt'), text);
      const digest = (value: string | Uint8Array) =>
        createHash('sha256').update(value).digest('hex');
      const originalDigest = digest(Buffer.from([0, 255, 1]));
      const representationDigest = digest(text);
      const view: RetrievalScope = {
        scope: 'retained-source',
        documents: [
          {
            key: { namespace: 'turn-source', id: 'selected.pdf' },
            revision: 'source-revision-with-processor',
            digest: originalDigest,
            size: 3,
            name: 'selected.pdf',
            media_type: 'application/pdf',
            content: {
              kind: 'representation',
              path: 'representation.txt',
              digest: representationDigest,
              size: Buffer.byteLength(text),
              processor: 'source-owned-processor:output-profile-v1',
              fragments: [
                { start: 0, end: 9, locator: 'page:1' },
                { start: 9, end: Buffer.byteLength(text), locator: 'page:2' },
              ],
              complete: false,
            },
          },
        ],
      };
      const generation = await service.publish(view, null);
      expect(await service.inspect(view.scope)).toBe(generation);
      const result = await service.search({
        mode: 'exact',
        query: 'needle',
        scopes: [view],
        limit: 20,
      });
      expect(result).toMatchObject({
        complete: false,
        coverage: { representations_complete: false },
        hits: [
          {
            digest: originalDigest,
            representation_digest: representationDigest,
            processor: 'source-owned-processor:output-profile-v1',
            locator: { kind: 'text', start: 9, end: 15, original: 'page:2' },
          },
        ],
      });
      const cancellation = new AbortController();
      cancellation.abort();
      await expect(
        service.search(
          { mode: 'exact', query: 'needle', scopes: [view], limit: 20 },
          cancellation.signal
        )
      ).rejects.toThrow();
      expect(await service.inspect(view.scope)).toBe(generation);
    },
    TEST_TIMEOUT_MS
  );

  it(
    'returns only generic exact digest-window positions and refuses incomplete byte or match coverage',
    async () => {
      const fixture = createFixture();
      const service = await createService(fixture, 10_000);
      const bytes = Buffer.from('binary\0needle\0needle');
      writeFileSync(join(fixture.sourcesRoot, 'source'), bytes);
      const request = {
        path: 'source',
        source_bytes: bytes.length,
        start: 0,
        end: bytes.length,
        patterns: [
          {
            window_bytes: 6,
            encoding: 'bytes' as const,
            digests: [createHash('sha256').update('needle').digest('hex')],
          },
        ],
        bounds: { max_bytes: bytes.length, max_matches: 2, timeout_ms: 1000 },
      };
      expect(await service.digestWindows(request)).toEqual({
        start: 0,
        end: bytes.length,
        bytes: bytes.length,
        range_digest: createHash('sha256').update(bytes).digest('hex'),
        matches: [
          { start: 7, end: 13 },
          { start: 14, end: 20 },
        ],
      });
      await expect(
        service.digestWindows({ ...request, bounds: { ...request.bounds, max_matches: 1 } })
      ).rejects.toMatchObject({ code: 'resource-limited', uncertain: false });
      await expect(
        service.digestWindows({ ...request, bounds: { ...request.bounds, max_bytes: 1 } })
      ).rejects.toMatchObject({ code: 'resource-limited', uncertain: false });
      await expect(service.digestWindows({ ...request, path: '../source' })).rejects.toMatchObject({
        code: 'invalid-request',
        uncertain: false,
      });
      await expect(service.health()).resolves.toBeUndefined();
    },
    TEST_TIMEOUT_MS
  );
  it(
    'cancels an active generic scan and starts a fresh healthy child for the next operation',
    async () => {
      const fixture = createFixture();
      const service = await createService(fixture, 10_000);
      const bytes = Buffer.alloc(1024 * 1024, 65);
      writeFileSync(join(fixture.sourcesRoot, 'source'), bytes);
      await service.start();
      const firstPid = await waitForKernelPid(fixture);
      const controller = new AbortController();
      const originalWrite = Socket.prototype.write;
      const write = vi.spyOn(Socket.prototype, 'write').mockImplementation(function (
        this: Socket,
        chunk: string | Uint8Array,
        encoding?: BufferEncoding | ((error?: Error | null) => void),
        cb?: (error?: Error | null) => void
      ) {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        const result = originalWrite.call(this, chunk, encoding as never, cb as never);
        if (text.includes('"op":"digest-windows"')) controller.abort();
        return result;
      });
      const scan = service.digestWindows(
        {
          path: 'source',
          source_bytes: bytes.length,
          start: 0,
          end: bytes.length,
          patterns: [{ window_bytes: 43, encoding: 'bytes', digests: ['0'.repeat(64)] }],
          bounds: { max_bytes: bytes.length, max_matches: 1, timeout_ms: 10000 },
        },
        controller.signal
      );
      try {
        await expect(scan).rejects.toMatchObject({ uncertain: false });
      } finally {
        write.mockRestore();
      }
      // Abort must terminate the active child before the rejected scan settles, not reuse it.
      expect(existsSync(`/proc/${firstPid}`)).toBe(false);
      await expect(service.health()).resolves.toBeUndefined();
      const nextPid = await waitForKernelPid(fixture);
      expect(nextPid).not.toBe(firstPid);
    },
    TEST_TIMEOUT_MS
  );
  it(
    'starts a healthy service, restarts a failed child with no retained scope grant, and shuts it down',
    async () => {
      const fixture = createFixture();
      const service = await createService(fixture, 2_000);

      await service.start();
      await service.health();
      const firstPid = await waitForKernelPid(fixture);

      const view = createInlineView('private', 'private-marker');
      await expect(service.publish(view, null)).resolves.toHaveLength(64);
      await expect(
        service.search({ mode: 'exact', query: 'private-marker', scopes: [view], limit: 20 })
      ).resolves.toMatchObject({
        complete: true,
        hits: [{ scope: 'private' }],
      });

      signalKernel(firstPid, fixture, 'SIGKILL');

      const revoked = await service.search({
        mode: 'exact',
        query: 'private-marker',
        scopes: [],
        limit: 20,
      });
      const restartedPid = await waitForKernelPid(fixture);
      expect(restartedPid).not.toBe(firstPid);
      expect(revoked).toMatchObject({
        complete: true,
        generations: {},
        hits: [],
        coverage: { admitted_objects: 0 },
      });

      await service.close();
      await expect(waitForKernelExit(restartedPid)).resolves.toBeUndefined();
      await expect(service.health()).rejects.toMatchObject({
        code: 'unavailable',
        uncertain: false,
      });
    },
    TEST_TIMEOUT_MS
  );

  it(
    'does not replay a publish whose acknowledgement was lost',
    async () => {
      const fixture = createFixture();
      const service = await createService(fixture, 10_000);
      const document = createLargeFileDocument(fixture.sourcesRoot, 'large-source');
      const view = { scope: 'uncertain', documents: [document] };

      try {
        await service.start();
        const pid = await waitForKernelPid(fixture);
        const pending = service.publish(view, null);
        const scopeDirectory = join(
          fixture.storeRoot,
          createHash('sha256').update(view.scope).digest('hex')
        );

        await waitFor(
          () =>
            readdirSync(scopeDirectory, { withFileTypes: true }).some(
              (entry) => entry.isDirectory() && entry.name === `.stage-${pid}`
            ),
          'kernel publication staging directory'
        );
        signalKernel(pid, fixture, 'SIGSTOP');
        expect(existsSync(join(scopeDirectory, 'CURRENT'))).toBe(false);
        signalKernel(pid, fixture, 'SIGKILL');

        await expect(pending).rejects.toMatchObject({
          code: 'unavailable',
          uncertain: true,
        });

        await expect(service.inspect(view.scope)).resolves.toBeNull();

        // Also when a prior generation is already committed, a lost publish acknowledgement stays uncertain and never replays onto the restarted child.
        const existingGeneration = await service.publish(
          createInlineView(view.scope, 'committed-v1'),
          null
        );
        expect(await service.inspect(view.scope)).toBe(existingGeneration);
        const secondPid = await waitForKernelPid(fixture);
        const pendingSecond = service.publish(view, existingGeneration);
        await waitFor(
          () =>
            readdirSync(scopeDirectory, { withFileTypes: true }).some(
              (entry) => entry.isDirectory() && entry.name === `.stage-${secondPid}`
            ),
          'second kernel publication staging directory'
        );
        signalKernel(secondPid, fixture, 'SIGSTOP');
        expect(existsSync(join(scopeDirectory, 'CURRENT'))).toBe(true);
        signalKernel(secondPid, fixture, 'SIGKILL');
        await expect(pendingSecond).rejects.toMatchObject({
          code: 'unavailable',
          uncertain: true,
        });
        await expect(service.inspect(view.scope)).resolves.toBe(existingGeneration);
      } finally {
        await service.close();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'bounds a stopped RPC, terminates the failed child, and serves the next explicit operation',
    async () => {
      const fixture = createFixture();
      const service = await createService(fixture, RPC_TIMEOUT_MS);

      try {
        await service.start();
        const stoppedPid = await waitForKernelPid(fixture);
        signalKernel(stoppedPid, fixture, 'SIGSTOP');
        const startedAt = Date.now();

        await expect(service.inspect('blocked')).rejects.toMatchObject({
          code: 'resource-limited',
          uncertain: false,
        });
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        await expect(waitForKernelExit(stoppedPid)).resolves.toBeUndefined();

        await expect(service.health()).resolves.toBeUndefined();
        const restartedPid = await waitForKernelPid(fixture);
        expect(restartedPid).not.toBe(stoppedPid);
      } finally {
        await service.close();
      }
    },
    TEST_TIMEOUT_MS
  );

  it(
    'spills many inline documents in one batch, cleans up the call directory, and maps conflict/invalid-request failures',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'openkit-retrieval-batch-spill-'));
      testRoots.push(root);
      const storeRoot = join(root, 'indexes', 'retrieval');
      mkdirSync(storeRoot, { recursive: true });
      const service = await createService({ sourcesRoot: root, storeRoot }, 30_000);

      // 300 x ~2 KiB documents exceed the 1 MiB encoded inline ceiling so over 100 spill via one batch.
      const padding = 'ordinary catalog prose '.repeat(80);
      const documents: RetrievalDocument[] = Array.from({ length: 300 }, (_, index) => {
        const text = `Document ${index} batch-spill-needle ${padding}\n`;
        return {
          key: { namespace: 'batch-spill', id: `doc-${String(index).padStart(3, '0')}` },
          revision: '1',
          digest: createHash('sha256').update(text, 'utf8').digest('hex'),
          size: Buffer.byteLength(text, 'utf8'),
          name: `doc-${index}.txt`,
          media_type: 'text/plain',
          content: { kind: 'inline-text' as const, text },
        };
      });
      const view: RetrievalScope = { scope: 'batch-spill-scope', documents };
      const generation = await service.publish(view, null);
      expect(generation).toMatch(/^[a-f0-9]{64}$/);
      const found = await service.search({
        mode: 'lexical',
        query: 'batch-spill-needle',
        scopes: [view],
        limit: 400,
      });
      expect(found.complete).toBe(true);
      expect(found.coverage.admitted_objects).toBe(300);
      expect(found.coverage.matching_documents).toBe(300);

      const transportDirs = () =>
        readdirSync(storeRoot).filter((name) => name.startsWith('.inline-transport-'));
      expect(transportDirs()).toEqual([]);

      // Tampered digest on a spilled (>64 KiB) document must raise conflict and leave zero temp dirs.
      const largeBody = 'spill conflict body '.repeat(4000);
      await expect(
        service.publish(
          {
            scope: 'batch-spill-conflict',
            documents: [
              {
                key: { namespace: 'batch-spill', id: 'bad-digest' },
                revision: '1',
                digest: '0'.repeat(64),
                size: Buffer.byteLength(largeBody, 'utf8'),
                name: 'bad.txt',
                media_type: 'text/plain',
                content: { kind: 'inline-text', text: largeBody },
              },
            ],
          },
          null
        )
      ).rejects.toMatchObject({ code: 'conflict', uncertain: false });
      expect(transportDirs()).toEqual([]);

      // Lone UTF-16 surrogate in a spilled document must raise invalid-request and clean up.
      const badUtf8 = `${largeBody}\uD800`;
      await expect(
        service.publish(
          {
            scope: 'batch-spill-invalid',
            documents: [
              {
                key: { namespace: 'batch-spill', id: 'bad-utf8' },
                revision: '1',
                digest: createHash('sha256').update(badUtf8, 'utf8').digest('hex'),
                size: Buffer.byteLength(badUtf8, 'utf8'),
                name: 'bad-utf8.txt',
                media_type: 'text/plain',
                content: { kind: 'inline-text', text: badUtf8 },
              },
            ],
          },
          null
        )
      ).rejects.toMatchObject({ code: 'invalid-request', uncertain: false });
      expect(transportDirs()).toEqual([]);
    },
    TEST_TIMEOUT_MS
  );
});

async function createService(
  fixture: { sourcesRoot: string; storeRoot: string },
  timeoutMs: number
): Promise<RetrievalService> {
  const executable = await retrievalExecutable();
  selectedKernelExecutable = executable;
  const service = new RetrievalService({
    executable,
    sourcesRoot: fixture.sourcesRoot,
    storeRoot: fixture.storeRoot,
    timeoutMs,
  });
  services.push(service);
  return service;
}

function createFixture(): { sourcesRoot: string; storeRoot: string } {
  const root = mkdtempSync(join(tmpdir(), 'openkit-retrieval-supervision-'));
  testRoots.push(root);
  const fixture = {
    sourcesRoot: join(root, 'sources'),
    storeRoot: join(root, 'store'),
  };
  mkdirSync(fixture.sourcesRoot, { recursive: true });
  mkdirSync(fixture.storeRoot, { recursive: true });
  return fixture;
}

function createInlineView(scope: string, text: string): RetrievalScope {
  const digest = createHash('sha256').update(text).digest('hex');
  return {
    scope,
    documents: [
      {
        key: { namespace: 'nanocore-test', id: 'inline-source' },
        revision: '1',
        digest,
        size: Buffer.byteLength(text),
        name: 'inline-source',
        media_type: 'text/plain',
        content: { kind: 'inline-text' as const, text },
      },
    ],
  };
}

function createLargeFileDocument(sourcesRoot: string, name: string): RetrievalDocument {
  mkdirSync(sourcesRoot, { recursive: true });
  const path = join(sourcesRoot, name);
  const descriptor = openSync(path, 'wx', 0o600);
  const block = Buffer.alloc(64 * 1024, 0x61);
  const digest = createHash('sha256');
  try {
    for (let written = 0; written < LARGE_SOURCE_BYTES; written += block.length) {
      writeSync(descriptor, block);
      digest.update(block);
    }
  } finally {
    closeSync(descriptor);
  }
  return {
    key: { namespace: 'nanocore-test', id: name },
    revision: '1',
    digest: digest.digest('hex'),
    size: LARGE_SOURCE_BYTES,
    name,
    media_type: 'text/plain',
    content: { kind: 'text' as const, path: name },
  };
}

async function waitForKernelPid(fixture: {
  sourcesRoot: string;
  storeRoot: string;
}): Promise<number> {
  let found: number | undefined;
  await waitFor(() => {
    found = findKernelPids(fixture)[0];
    return found !== undefined;
  }, 'retrieval-kernel child process');
  return found as number;
}

function findKernelPids(fixture: { sourcesRoot: string; storeRoot: string }): number[] {
  return readdirSync('/proc', { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => Number(entry.name))
    .filter((pid) => {
      try {
        const args = readFileSync(`/proc/${pid}/cmdline`)
          .toString('utf8')
          .split('\0')
          .filter(Boolean);
        const matchesProgram =
          args[0]?.endsWith('/retrieval-kernel') === true ||
          (selectedKernelExecutable !== undefined && args[0] === selectedKernelExecutable);
        return (
          matchesProgram &&
          args.includes('service') &&
          args.includes(fixture.sourcesRoot) &&
          args.includes(fixture.storeRoot)
        );
      } catch {
        return false;
      }
    });
}

function signalKernel(
  pid: number,
  fixture: { sourcesRoot: string; storeRoot: string },
  signal: NodeJS.Signals
): void {
  if (!findKernelPids(fixture).includes(pid)) {
    throw new Error(`Refusing to signal PID ${pid}: it is not the fixture Retrieval Kernel.`);
  }
  process.kill(pid, signal);
}

async function waitForKernelExit(pid: number): Promise<void> {
  await waitFor(() => !existsSync(`/proc/${pid}`), `retrieval-kernel PID ${pid} to exit`);
}

async function waitFor(predicate: () => boolean, subject: string): Promise<void> {
  const deadline = Date.now() + PROCESS_OBSERVATION_MS;
  while (Date.now() < deadline) {
    try {
      if (predicate()) return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`Timed out while waiting for ${subject}.`);
}

function registerRetrievalPreparationTests() {
  const roots: string[] = [];
  const services: RetrievalService[] = [];
  afterEach(async () => {
    await Promise.all(services.splice(0).map((service) => service.close()));
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { obstruction: 'nested derived bytes exceed capacity', code: 'resource-limited' },
    { obstruction: 'nested derived entry links outside the store', code: 'unavailable' },
  ] as const)(
    'refuses publication when $obstruction and permits a corrected request',
    async ({ code }) => {
      const root = mkdtempSync(join(tmpdir(), 'retrieval-preparation-'));
      roots.push(root);
      const sourcesRoot = join(root, 'sources');
      const storeRoot = join(root, 'store');
      const blocker = join(storeRoot, 'nested', 'deeper', 'entry');
      mkdirSync(sourcesRoot);
      mkdirSync(join(storeRoot, 'nested', 'deeper'), { recursive: true });
      const text = 'original source needle\n';
      const sourcePath = join(sourcesRoot, 'source.txt');
      writeFileSync(sourcePath, text);
      // Retrieval Kernel: Searchable Representations bounds derived disk; pin admission before the run.
      const service = new RetrievalService({
        executable: await retrievalExecutable(),
        sourcesRoot,
        storeRoot,
        storeLimitBytes: 512 * 1024 * 1024 + 32 * 1024,
      });
      services.push(service);
      const view: RetrievalScope = {
        scope: 'preparation',
        documents: [
          {
            key: { namespace: 'preparation-test', id: 'source' },
            revision: '1',
            digest: createHash('sha256').update(text).digest('hex'),
            size: Buffer.byteLength(text),
            name: 'source.txt',
            media_type: 'text/plain',
            content: { kind: 'text', path: 'source.txt' },
          },
        ],
      };
      if (code === 'resource-limited') writeFileSync(blocker, Buffer.alloc(64 * 1024));
      else symlinkSync(sourcePath, blocker);
      const failure: unknown = await service.publish(view, null).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(RetrievalServiceError);
      expect(failure).toMatchObject({ code, uncertain: false });
      expect(await service.inspect(view.scope)).toBeNull();
      expect(readFileSync(sourcePath, 'utf8')).toBe(text);
      unlinkSync(blocker);
      const generation = await service.publish(view, null);
      expect(await service.inspect(view.scope)).toBe(generation);
      expect(
        await service.search({ mode: 'exact', query: 'needle', scopes: [view], limit: 1 })
      ).toMatchObject({ complete: true, hits: [{ key: view.documents[0]!.key }] });
      expect(readFileSync(sourcePath, 'utf8')).toBe(text);
    },
    30_000
  );
}
registerRetrievalPreparationTests();
