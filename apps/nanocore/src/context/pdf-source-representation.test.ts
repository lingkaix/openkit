// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, expect, it } from 'vitest';
import { closeRetrievalServices } from '../retrieval-service.js';
import { FileAdmissionError, FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import {
  pdfSourceRetrievalDocument,
  searchPdfSourceSnapshot,
} from './pdf-source-representation.js';
import { PDF_TEXT_LAYER_LIMITS } from './pdf-text-layer.js';
import { WEAVON_DOCUMENT_TEXT_LIMITS } from './weavon-document-text.js';
import type { WorkerContextPackageSourceFile } from './worker-context-package.js';

const roots: string[] = [];
afterEach(async () => {
  await closeRetrievalServices();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Synthetic current text tests transport and search; native extraction has its own real PDF suite. */
function fixture() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'pdf-source-retrieval-'));
  roots.push(dataRoot);
  const workspaceId = allocateEntityId('ws');
  const workspaceRoot = join(dataRoot, 'workspaces', workspaceId);
  const threadId = allocateEntityId('th');
  const turnId = allocateEntityId('tu');
  const artifactId = allocateEntityId('ar');
  const packageRoot = join(workspaceRoot, 'threads', threadId, 'turns', turnId, 'context-package');
  const representationPath = join(workspaceRoot, 'current-selected.txt');
  mkdirSync(workspaceRoot, { recursive: true });
  const text = 'first page\n\fsecond needle\n';
  const firstEnd = Buffer.byteLength('first page\n\f');
  const bytes = Buffer.byteLength(text);
  const sha = (value: string | Uint8Array) =>
    `sha256:${createHash('sha256').update(value).digest('hex')}`;
  writeFileSync(representationPath, text);
  const source: WorkerContextPackageSourceFile = {
    source: {
      kind: 'artifact',
      reference: { scopeId: `artifact/workspace/${workspaceId}`, objectId: artifactId },
      artifactVersion: 1,
    },
    originalDigest: sha(Buffer.from([0, 255, 2])),
    byteLength: 3,
    mediaType: 'application/pdf',
    packagePath: 'sources/selected.txt',
    projection: {
      kind: 'excerpt',
      sourceRevision: '1',
      representationId: 'pdf-text-layer:test-profile',
      representationDigest: sha(text),
      representationByteLength: bytes,
      deliveredDigest: sha('first page'),
      ranges: [{ start: 0, end: 10 }],
      byteLength: 10,
      truncated: true,
      availability: 'incomplete',
      pdfTextLayer: {
        processor: {
          id: 'weavon-pdf-text-layer-v1',
          resourceProfileDigest: sha('synthetic transport fixture'),
          weavonVersion: 'fixture',
          splitterVersion: 'fixture',
          nodeVersion: 'fixture',
          configuration: {
            ...PDF_TEXT_LAYER_LIMITS,
            encoding: 'UTF-8',
            textLayout: 'weavon-plain-per-page-v1',
            outputFormat: 'plain',
            sandbox: true,
            noConfig: true,
            eol: 'unix',
            heapScope: 'v8-old-generation',
            memoryBytes: WEAVON_DOCUMENT_TEXT_LIMITS.memoryBytes,
            memoryScope: 'address-space',
          },
        },
        pages: [
          {
            page: 1,
            coordinateSpace: 'representation-utf8',
            startByte: 0,
            endByte: firstEnd,
            hasText: true,
          },
          {
            page: 2,
            coordinateSpace: 'representation-utf8',
            startByte: firstEnd,
            endByte: bytes,
            hasText: true,
          },
        ],
        coverage: {
          kind: 'pdf-text-layer',
          complete: false,
          provesCompleteBodyAbsence: false,
          totalPages: 3,
          processedPages: 2,
          pagesWithoutText: [],
          reason: 'page-limit',
        },
      },
    },
  };
  const currentSource = {
    ...source,
    deliveredBytes: Buffer.from('first page'),
    assertUnchanged() {},
    open: async function* () {
      yield Buffer.from([0, 255, 2]);
    },
    openRepresentation: async function* () {
      const { readFile } = await import('node:fs/promises');
      yield await readFile(representationPath);
    },
  };
  const admission = new FileStorageAdmission(dataRoot, () => 0n);
  return {
    dataRoot,
    workspaceRoot,
    packageRoot,
    threadId,
    turnId,
    source,
    currentSource,
    admission,
    representationPath,
  };
}

it('keeps original identity separate from processor, representation bytes and page coordinates', () => {
  const f = fixture();
  const document = pdfSourceRetrievalDocument(
    f.source,
    relative(f.dataRoot, f.representationPath)
  )!;
  expect(document.digest).toBe(f.source.originalDigest.slice(7));
  expect(document.size).toBe(3);
  expect(document.content).toMatchObject({
    kind: 'representation',
    digest: f.source.projection.representationDigest.slice(7),
    processor: 'pdf-text-layer:test-profile',
    complete: false,
    fragments: [
      { start: 0, end: 12 },
      { start: 12, end: 26 },
    ],
  });
  expect(JSON.stringify(document)).not.toContain(f.dataRoot);
  f.source.projection.kind = 'descriptor';
  expect(pdfSourceRetrievalDocument(f.source, 'unused')).toBeNull();
});

it('searches current exact text with real kernel page provenance and withholds results after revocation', async () => {
  const f = fixture();
  const query = { mode: 'exact' as const, query: 'needle', limit: 20 };
  const result = await searchPdfSourceSnapshot({ ...f, query, assertCurrent() {} });
  expect(result).toMatchObject({
    status: 'ready',
    result: {
      complete: false,
      hits: [
        {
          digest: f.source.originalDigest.slice(7),
          representation_digest: f.source.projection.representationDigest.slice(7),
          processor: 'pdf-text-layer:test-profile',
          locator: {
            kind: 'text',
            start: 19,
            end: 25,
            original: `${JSON.stringify(f.source.source.reference)}#page=2`,
          },
        },
      ],
    },
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(48 * 1024);
  let checks = 0;
  expect(
    await searchPdfSourceSnapshot({
      ...f,
      query,
      assertCurrent() {
        checks += 1;
        if (checks === 5) throw new Error('private authority detail');
      },
    })
  ).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(checks).toBe(5);
  writeFileSync(
    f.representationPath,
    Buffer.alloc(f.source.projection.representationByteLength, 0x78)
  );
  const changed = await searchPdfSourceSnapshot({ ...f, query, assertCurrent() {} });
  expect(changed).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(JSON.stringify(changed)).not.toContain('needle');
  unlinkSync(f.representationPath);
  const missing = await searchPdfSourceSnapshot({ ...f, query, assertCurrent() {} });
  expect(missing).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(JSON.stringify(missing)).not.toContain('needle');
}, 30_000);

it('propagates missing staging cleanup and retains capacity after current-source proof fails', async () => {
  const f = fixture();
  const capacity = {
    stagingBytes: 262_144n,
    publicationBytes: 0n,
    extractionBytes: 0n,
    derivativeBytes: 0n,
  };
  const admission = new FileStorageAdmission(
    f.dataRoot,
    () => 0n,
    () => 262_144n
  );
  admission.reserve(capacity).release();
  await expect(
    searchPdfSourceSnapshot({
      ...f,
      admission,
      query: { mode: 'exact', query: 'needle', limit: 20 },
      assertCurrent() {},
      currentSource: {
        ...f.currentSource,
        assertUnchanged() {
          const parent = join(dirname(f.workspaceRoot), '.staging');
          const entries = readdirSync(parent);
          expect(entries).toHaveLength(1);
          rmSync(join(parent, entries[0]!), { recursive: true });
          throw new Error('Current source proof is unavailable.');
        },
      },
    })
  ).rejects.toMatchObject({ code: 'ENOENT' });
  // Work Resource capacity admission releases only after successful, proved cleanup.
  expect(() => admission.reserve(capacity)).toThrow(FileAdmissionError);
});
