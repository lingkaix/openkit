// openkit-test-platform: posix
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readlinkSync, rmSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { ArtifactSchema } from '@openkit/protocol';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { stageArtifactPayload } from '../storage/artifacts/file-payload.js';
import { withCanonicalFileWriteAdmission } from '../storage/canonical-write-capacity.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { prepareArtifactSourceInputs } from './artifact-source-files.js';
import {
  isWeavonPlainRepresentationId,
  processWeavonDocumentText,
  resolveWeavonExecutable,
  WEAVON_DOCUMENT_MEDIA_TYPES,
  WEAVON_DOCUMENT_TEXT_LIMITS,
  WEAVON_PINNED_RELEASE,
  type WeavonDocumentFormat,
  type WeavonDocumentMediaType,
  type WeavonDocumentTextSource,
} from './weavon-document-text.js';
import {
  createWorkerContextPackageFiles,
  writeWorkerContextPackageFiles,
} from './worker-context-package.js';
import { readWorkerSourceSnapshot } from './worker-source-read.js';

type Artifact = z.infer<typeof ArtifactSchema>;

// Observe production Weavon child launches while running the real static binary.
const observations = vi.hoisted(() => ({
  launches: [] as {
    command: string;
    args: string[];
    cwd?: string | URL;
    pid?: number;
    signal?: string | null;
    code?: number | null;
    env?: NodeJS.ProcessEnv;
  }[],
  onConvert: undefined as ((child: ChildProcess) => void) | undefined,
}));

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const command = args[0];
      const argv = (args[1] as string[] | undefined) ?? [];
      const options = args[2];
      const hold = argv.includes('--sandbox') ? observations.onConvert : undefined;
      // Keep stdin open without EOF so even a fast converter must wait for its input.
      const childArgs = hold ? [...argv.slice(0, -1), '-'] : argv;
      const child = hold
        ? actual.spawn(command, childArgs, {
            ...options,
            stdio: ['pipe', 'pipe', 'pipe'],
          })
        : actual.spawn(...args);
      const entry = {
        command,
        args: childArgs,
        cwd: options?.cwd,
        pid: child.pid,
        signal: null as string | null,
        env: options?.env,
      };
      observations.launches.push(entry);
      child.on('close', (code, signal) => {
        entry.signal = signal;
        Object.assign(entry, { code });
      });
      hold?.(child);
      return child;
    },
  };
});

const roots: string[] = [];
let weavonBinary = '';

beforeAll(async () => {
  const resolved = await resolveWeavonExecutable();
  if (!resolved) {
    const environment = process.env.OPENKIT_TEST_ENVIRONMENT || 'unset';
    throw new Error(
      `weavon binary required by this deterministic suite; found absent in environment ${environment}. Install: pnpm document-reader:install --directory <dir on PATH>. Pin: scripts/document-reader-tools.json`
    );
  }
  weavonBinary = resolved;
});

afterEach(async () => {
  vi.unstubAllEnvs();
  observations.launches.length = 0;
  observations.onConvert = undefined;
  await shutdownControlStoreWorkerClient();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function sha(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

// The pinned reader supports Linux only. Wait for prlimit to exec it, then confirm
// the kernel observed the stop before allowing cancellation or crediting a timeout.
function holdConversion(onStopped?: (pid: number) => void) {
  const state = { stopped: false, rescued: false };
  observations.onConvert = (child) => {
    const pid = child.pid;
    if (pid === undefined) return;
    let requested = false;
    const poll = setInterval(() => {
      try {
        if (!requested) {
          if (readlinkSync(`/proc/${pid}/exe`) !== weavonBinary) return;
          requested = child.kill('SIGSTOP');
          return;
        }
        if (!/^State:\s+T\b/m.test(readFileSync(`/proc/${pid}/status`, 'utf8'))) return;
      } catch {
        // Exit before readiness leaves stopped false. The close handler drains the timers.
        return;
      }
      clearInterval(poll);
      state.stopped = true;
      onStopped?.(pid);
    }, 2);
    // A missing production kill must fail the test without leaking a stopped child.
    const rescue = setTimeout(() => {
      state.rescued = true;
      child.kill('SIGKILL');
    }, 2000);
    child.once('close', () => {
      clearInterval(poll);
      clearTimeout(rescue);
    });
  };
  return state;
}

/** Computes standard CRC-32 for stored in-memory ZIP container fixtures. */
function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Builds a minimal valid uncompressed ZIP archive in memory without external libraries. */
function storedZip(entries: ReadonlyArray<readonly [string, string | Buffer]>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const dataBytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const checksum = crc32(dataBytes);
    const local = Buffer.alloc(30 + nameBytes.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBytes.length, 18);
    local.writeUInt32LE(dataBytes.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    nameBytes.copy(local, 30);
    locals.push(local, dataBytes);

    const central = Buffer.alloc(46 + nameBytes.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBytes.length, 20);
    central.writeUInt32LE(dataBytes.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBytes.copy(central, 46);
    centrals.push(central);
    offset += local.length + dataBytes.length;
  }
  const centralSize = centrals.reduce((total, entry) => total + entry.length, 0);
  const trailer = Buffer.alloc(22);
  trailer.writeUInt32LE(0x06054b50, 0);
  trailer.writeUInt16LE(entries.length, 8);
  trailer.writeUInt16LE(entries.length, 10);
  trailer.writeUInt32LE(centralSize, 12);
  trailer.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, trailer]);
}

function makeDocx(paragraphs: readonly string[], xmlProlog = ''): Buffer {
  const body = paragraphs.map((line) => `<w:p><w:r><w:t>${line}</w:t></w:r></w:p>`).join('');
  return storedZip([
    [
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ],
    [
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    ],
    [
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>${xmlProlog}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`,
    ],
  ]);
}

function makePptx(paragraphs: readonly string[]): Buffer {
  const body = paragraphs.map((line) => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`).join('');
  return storedZip([
    [
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/><Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>',
    ],
    [
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/></Relationships>',
    ],
    [
      'ppt/presentation.xml',
      '<?xml version="1.0" encoding="UTF-8"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>',
    ],
    [
      'ppt/_rels/presentation.xml.rels',
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/></Relationships>',
    ],
    [
      'ppt/slides/slide1.xml',
      `<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:bodyPr/>${body}</p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    ],
  ]);
}

function makeOdt(paragraphs: readonly string[]): Buffer {
  const body = paragraphs.map((line) => `<text:p>${line}</text:p>`).join('');
  return storedZip([
    ['mimetype', 'application/vnd.oasis.opendocument.text'],
    [
      'META-INF/manifest.xml',
      '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.text"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/></manifest:manifest>',
    ],
    [
      'styles.xml',
      '<?xml version="1.0" encoding="UTF-8"?><office:document-styles xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.2"/>',
    ],
    [
      'content.xml',
      `<?xml version="1.0" encoding="UTF-8"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2"><office:body><office:text>${body}</office:text></office:body></office:document-content>`,
    ],
  ]);
}

function makeEpub(paragraphs: readonly string[]): Buffer {
  const body = paragraphs.map((line) => `<p>${line}</p>`).join('');
  return storedZip([
    ['mimetype', 'application/epub+zip'],
    [
      'META-INF/container.xml',
      '<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ],
    [
      'OEBPS/content.opf',
      '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>EPUB sample</dc:title><dc:language>en</dc:language></metadata><manifest><item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref id="ref1" idref="ch1"/></spine></package>',
    ],
    [
      'OEBPS/chapter1.xhtml',
      `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body>${body}</body></html>`,
    ],
  ]);
}

function makeHtml(paragraphs: readonly string[], extraBody = ''): Buffer {
  const body = paragraphs.map((line) => `<p>${line}</p>`).join('');
  return Buffer.from(`<!DOCTYPE html><html><body>${body}${extraBody}</body></html>`, 'utf8');
}

const FORMAT_CASES: ReadonlyArray<{
  format: WeavonDocumentFormat;
  mediaType: WeavonDocumentMediaType;
  bytes: Buffer;
  expectedText: string;
}> = [
  {
    format: 'docx',
    mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: makeDocx(['DOCX_ALPHA exact one', '你好世界 こんにちは']),
    expectedText: 'DOCX_ALPHA exact one\n\n你好世界 こんにちは\n',
  },
  {
    format: 'pptx',
    mediaType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    bytes: makePptx(['PPTX_ALPHA exact one', '你好世界 こんにちは']),
    expectedText: 'Slide 1\n\nPPTX_ALPHA exact one\n\n你好世界 こんにちは\n',
  },
  {
    format: 'odt',
    mediaType: 'application/vnd.oasis.opendocument.text',
    bytes: makeOdt(['ODT_ALPHA exact one', '你好世界 こんにちは']),
    expectedText: 'ODT_ALPHA exact one\n\n你好世界 こんにちは\n',
  },
  {
    format: 'epub',
    mediaType: 'application/epub+zip',
    bytes: makeEpub(['EPUB_ALPHA exact one', '你好世界 こんにちは']),
    expectedText: 'EPUB_ALPHA exact one\n\n你好世界 こんにちは\n',
  },
  {
    format: 'html',
    mediaType: 'text/html',
    bytes: makeHtml(['HTML_ALPHA exact one', '你好世界 こんにちは']),
    expectedText: 'HTML_ALPHA exact one\n\n你好世界 こんにちは\n',
  },
];

async function processorFixture(bytes: Buffer, format: WeavonDocumentFormat, chunkBytes = 64) {
  const root = await mkdtemp(join(tmpdir(), 'weavon-doc-test-'));
  roots.push(root);
  let reserved = 0;
  let opened = 0;
  const source: WeavonDocumentTextSource = {
    sourceKey: 'artifact:workspace_fixture:artifact_fixture:1',
    revision: '1',
    originalDigest: sha(bytes),
    byteLength: bytes.length,
    async *open() {
      opened++;
      for (let offset = 0; offset < bytes.length; offset += chunkBytes)
        yield bytes.subarray(offset, offset + chunkBytes);
    },
  };
  const input = {
    source,
    format,
    temporaryRoot: root,
    executable: weavonBinary,
    reserveTemporaryBytes(size: number) {
      reserved += size;
      let remaining = size;
      let held = true;
      return {
        recordWritten(count: bigint) {
          const numeric = Number(count);
          expect(numeric).toBeLessThanOrEqual(remaining);
          remaining -= numeric;
          reserved -= numeric;
        },
        release() {
          expect(held).toBe(true);
          held = false;
          reserved -= remaining;
          remaining = 0;
        },
      };
    },
  };
  return { input, root, reserved: () => reserved, opened: () => opened };
}

async function expectClean(f: Awaited<ReturnType<typeof processorFixture>>) {
  expect(f.reserved()).toBe(0);
  expect(await readdir(f.root)).toEqual([]);
}

async function artifactFixture(body: Buffer, mediaType: string) {
  const artifactId = 'ar_00000000-0000-7000-8000-0000000004ea';
  const root = await mkdtemp(join(tmpdir(), 'weavon-artifact-test-'));
  roots.push(root);
  const store = await createDemoStore({ dataRoot: root });
  const workspace = store.listWorkspaces().find((entry) => entry.kind === 'code')!;
  const workspaceRoot = join(root, 'workspaces', workspace.id);
  const admission = new FileStorageAdmission(root, () => 0n);
  const digest = sha(body);
  const artifact: Artifact = {
    id: artifactId,
    workspaceId: workspace.id,
    threadId: null,
    turnId: null,
    kind: 'file',
    title: 'document-fixture',
    status: 'ready',
    summary: null,
    version: 1,
    content: { format: 'file', byteLength: body.length, mediaType },
    contentDigest: digest,
    lastMutationRequestId: 'weavon-artifact-import',
    origin: {
      kind: 'imported',
      sourceKind: 'direct-import',
      sourceId: 'weavon-artifact-import',
      sourceDigest: digest,
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      requestId: 'weavon-artifact-import',
      recordedAt: '2026-12-09T00:00:00.000Z',
    },
    createdAt: '2026-12-09T00:00:00.000Z',
    updatedAt: '2026-12-09T00:00:00.000Z',
  };
  const reservation = admission.reserve({
    stagingBytes: BigInt(body.length) + 65_536n,
    publicationBytes: 65_536n,
    extractionBytes: 0n,
    derivativeBytes: 0n,
  });
  try {
    const stage = await stageArtifactPayload({
      workspaceRoot,
      source: Readable.from([body]),
      expectedByteLength: body.length,
      expectedDigest: digest,
      reservation,
    });
    try {
      withCanonicalFileWriteAdmission(admission, () => store.createArtifact(artifact, stage));
    } finally {
      await stage.remove();
    }
  } finally {
    reservation.release();
  }
  return {
    root,
    workspaceRoot,
    admission,
    artifact: store.getArtifact(workspace.id, artifact.id),
    assertCurrent: (captured: Readonly<Artifact>) => {
      expect(captured).toEqual(store.getArtifact(workspace.id, artifact.id));
    },
  };
}

describe('sandboxed Weavon plain-text document reader (ENG-WEAVON-1209)', () => {
  it('covers the exact declared format set', () => {
    expect(Object.values(WEAVON_DOCUMENT_MEDIA_TYPES)).toEqual([
      'docx',
      'pptx',
      'odt',
      'epub',
      'html',
    ]);
  });

  it.each(FORMAT_CASES)(
    'derives exact UTF-8 plain text for $format under the isolated child envelope',
    async ({ format, bytes, expectedText }) => {
      const f = await processorFixture(bytes, format);
      const result = await processWeavonDocumentText(f.input);
      expect(result.status).toBe('available');
      if (result.status !== 'available') throw new Error(result.reason);
      const d = result.derivative;
      expect(d.text).toBe(expectedText);
      expect(d.source.originalDigest).toBe(sha(bytes));
      expect(d.representationDigest).toBe(sha(expectedText));
      expect(d.representationDigest).not.toBe(d.source.originalDigest);
      expect(isWeavonPlainRepresentationId(d.representationId)).toBe(true);
      expect(d.processor).toMatchObject({
        id: 'weavon-plain-text-v1',
        weavonVersion: '0.3.0',
        configuration: {
          format,
          encoding: 'UTF-8',
          outputFormat: 'plain',
          sandbox: true,
          noConfig: true,
          memoryScope: 'address-space',
        },
      });
      expect(d.coverage).toEqual({
        kind: 'weavon-plain',
        complete: true,
        provesCompleteBodyAbsence: false,
      });
      await expectClean(f);
      const convertLaunch = observations.launches.find((launch) =>
        launch.args.includes('--sandbox')
      );
      expect(convertLaunch).toBeDefined();
      expect(convertLaunch!.command).toMatch(/\/prlimit$/);
      expect(convertLaunch!.cwd).toBe('/');
      expect(convertLaunch!.env).toEqual({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' });
      expect(convertLaunch!.args).toEqual([
        `--as=${WEAVON_DOCUMENT_TEXT_LIMITS.memoryBytes}`,
        '--',
        weavonBinary,
        '--sandbox',
        '--no-config',
        '--diagnostics=json',
        '-f',
        format,
        '-t',
        'plain',
        expect.stringMatching(/\/weavon-doc-text-[^/]+\/input\.pdf$/),
      ]);
      expect(convertLaunch!.args).not.toContain('--include-before-body');
    }
  );

  it.each(FORMAT_CASES)(
    'populates the existing Artifact representation slot without page locators for $format and reads byte-range chunks',
    async ({ mediaType, bytes, expectedText }) => {
      vi.stubEnv('OPENKIT_WEAVON_EXECUTABLE', weavonBinary);
      const f = await artifactFixture(bytes, mediaType);
      const [source] = await prepareArtifactSourceInputs({
        workspaceRoot: f.workspaceRoot,
        artifacts: [f.artifact],
        assertCurrent: f.assertCurrent,
        admission: f.admission,
      });
      expect(source).toBeDefined();
      expect(source!.projection.kind).toBe('body');
      expect(source!.projection.availability).toBe('available');
      expect(isWeavonPlainRepresentationId(source!.projection.representationId)).toBe(true);
      expect(source!.projection.pdfTextLayer).toBeUndefined();
      expect(source!.projection.representationDigest).toBe(sha(expectedText));
      expect(source!.projection.representationDigest).not.toBe(source!.originalDigest);
      expect(Buffer.from(source!.deliveredBytes).toString('utf8')).toBe(expectedText);
      expect(source!.projection.ranges).toEqual([
        { start: 0, end: Buffer.byteLength(expectedText, 'utf8') },
      ]);
      const pkg = createWorkerContextPackageFiles({
        workspaceId: f.artifact.workspaceId,
        threadId: 'th_00000000-0000-7000-8000-0000000004fa',
        turnId: 'tu_00000000-0000-7000-8000-0000000004ff',
        workerRequestItemId: 'it_00000000-0000-7000-8000-0000000004ef',
        workerRequestBytes: 'Read derived document',
        includedItemIds: ['it_00000000-0000-7000-8000-0000000004ef'],
        contextBudgetTokens: 4096,
        materialSelections: [],
        sourceFiles: [source!],
      });
      await writeWorkerContextPackageFiles(f.workspaceRoot, pkg, { admission: f.admission });
      const persisted = pkg.sourceFiles![0]!;
      const read = await readWorkerSourceSnapshot({
        source: persisted,
        currentSource: source!,
        assertCurrent: () => {},
        mode: 'preview',
      });
      expect(read).toMatchObject({
        status: 'ready',
        text: expectedText,
        sourceByteLength: bytes.length,
        coverage: { kind: 'weavon-plain', complete: true, provesCompleteBodyAbsence: false },
      });
    }
  );

  it('serves multi-chunk byte-range continuation for large derived Weavon plain text', async () => {
    vi.stubEnv('OPENKIT_WEAVON_EXECUTABLE', weavonBinary);
    const paragraphs = Array.from(
      { length: 120 },
      (_, i) => `Line ${i}: derived document body marker`
    );
    const f = await artifactFixture(makeHtml(paragraphs), 'text/html');
    const [source] = await prepareArtifactSourceInputs({
      workspaceRoot: f.workspaceRoot,
      artifacts: [f.artifact],
      assertCurrent: f.assertCurrent,
      admission: f.admission,
    });
    expect(source!.projection.kind).toBe('excerpt');
    expect(source!.projection.availability).toBe('incomplete');
    expect(source!.projection.pdfTextLayer).toBeUndefined();
    const chunks: Uint8Array[] = [];
    for await (const chunk of source!.openRepresentation!(new AbortController().signal))
      chunks.push(chunk);
    const complete = Buffer.concat(chunks);
    const pkg = createWorkerContextPackageFiles({
      workspaceId: f.artifact.workspaceId,
      threadId: 'th_00000000-0000-7000-8000-0000000004fa',
      turnId: 'tu_00000000-0000-7000-8000-0000000004ff',
      workerRequestItemId: 'it_00000000-0000-7000-8000-0000000004ef',
      workerRequestBytes: 'Read large derived document',
      includedItemIds: ['it_00000000-0000-7000-8000-0000000004ef'],
      contextBudgetTokens: 4096,
      materialSelections: [],
      sourceFiles: [source!],
    });
    const persisted = pkg.sourceFiles![0]!;
    const first = await readWorkerSourceSnapshot({
      source: persisted,
      currentSource: source!,
      assertCurrent: () => {},
      mode: 'preview',
    });
    if (first.status !== 'ready' || !first.cursor) throw new Error('Expected continued preview.');
    const collected = [Buffer.from(first.text, 'utf8')];
    let cursor = first.cursor;
    while (cursor) {
      const next = await readWorkerSourceSnapshot({
        source: persisted,
        currentSource: source!,
        assertCurrent: () => {},
        mode: 'read',
        cursor,
      });
      if (next.status !== 'ready') throw new Error(`Unexpected read failure: ${next.reason}`);
      collected.push(Buffer.from(next.text, 'utf8'));
      cursor = next.cursor;
    }
    expect(Buffer.concat(collected)).toEqual(complete);
  });

  it.each(FORMAT_CASES)(
    'returns a clear value-free failure class for a garbage $format file',
    async ({ format, mediaType }) => {
      vi.stubEnv('OPENKIT_WEAVON_EXECUTABLE', weavonBinary);
      const garbage = Buffer.concat([
        Buffer.from('malformed PRIVATE_CANARY '),
        Buffer.from([0x00, 0xff, 0xfe, 0x80]),
      ]);
      const pf = await processorFixture(garbage, format);
      const result = await processWeavonDocumentText(pf.input);
      expect(result).toEqual({
        status: 'unavailable',
        reason: 'invalid-document',
        complete: false,
        provesCompleteBodyAbsence: false,
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(pf.root);
      expect(serialized).not.toContain('PRIVATE_CANARY');
      expect(serialized).not.toContain('unpack');
      await expectClean(pf);

      const af = await artifactFixture(garbage, mediaType);
      const [source] = await prepareArtifactSourceInputs({
        workspaceRoot: af.workspaceRoot,
        artifacts: [af.artifact],
        assertCurrent: af.assertCurrent,
        admission: af.admission,
      });
      expect(source!.projection).toMatchObject({
        kind: 'descriptor',
        representationId: 'unavailable-weavon-plain-v1',
        availability: 'unavailable',
        ranges: [],
        truncated: true,
      });
      expect(JSON.parse(Buffer.from(source!.deliveredBytes).toString('utf8'))).toEqual({
        status: 'unavailable',
        reason: 'invalid-document',
      });
      expect(source!.openRepresentation).toBeUndefined();
    }
  );

  it('enforces input cap before opening, output cap via SIGKILL, wall-clock kill, and cancellation', async () => {
    // Input cap: refused before source open or spawn.
    const inputCap = await processorFixture(makeHtml(['Input cap body']), 'html');
    expect(
      await processWeavonDocumentText({ ...inputCap.input, limits: { maxInputBytes: 1 } })
    ).toEqual({
      status: 'unavailable',
      reason: 'resource-limited',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(inputCap.opened()).toBe(0);
    expect(observations.launches).toHaveLength(0);
    expect(
      await processWeavonDocumentText({
        ...inputCap.input,
        limits: { maxInputBytes: WEAVON_DOCUMENT_TEXT_LIMITS.maxInputBytes + 1 },
      })
    ).toMatchObject({ status: 'unavailable', reason: 'invalid-limits' });
    await expectClean(inputCap);

    // Output cap: parent enforces ceiling and kills child.
    const outputCap = await processorFixture(makeHtml(['x'.repeat(2000)]), 'html');
    const outputResult = await processWeavonDocumentText({
      ...outputCap.input,
      limits: { maxOutputBytes: 40 },
    });
    expect(outputResult).toEqual({
      status: 'unavailable',
      reason: 'resource-limited',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    await expectClean(outputCap);

    // Wall-clock kill: pause real weavon child with SIGSTOP and assert SIGKILL at parent deadline.
    observations.launches.length = 0;
    const wall = await processorFixture(makeHtml(['Wall deadline body']), 'html');
    const wallHold = holdConversion();
    const started = Date.now();
    const wallResult = await processWeavonDocumentText({
      ...wall.input,
      limits: { wallTimeMs: 200 },
    });
    const wallLaunch = observations.launches.find((launch) => launch.args.includes('--sandbox'));
    expect(wallHold).toEqual({ stopped: true, rescued: false });
    expect(wallResult).toEqual({
      status: 'unavailable',
      reason: 'resource-limited',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(wallLaunch?.signal).toBe('SIGKILL');
    expect(Date.now() - started).toBeLessThan(2000);
    await expectClean(wall);

    // Caller cancellation: kill real child and wait for exit before releasing staging.
    observations.launches.length = 0;
    const cancelled = await processorFixture(makeHtml(['Cancel body']), 'html');
    const controller = new AbortController();
    let childPid: number | undefined;
    const cancelHold = holdConversion((pid) => {
      childPid = pid;
      controller.abort();
    });
    expect(
      await processWeavonDocumentText({ ...cancelled.input, signal: controller.signal })
    ).toMatchObject({
      status: 'unavailable',
      reason: 'cancelled',
    });
    expect(cancelHold).toEqual({ stopped: true, rescued: false });
    expect(observations.launches.find((launch) => launch.args.includes('--sandbox'))?.signal).toBe(
      'SIGKILL'
    );
    expect(childPid).toBeTypeOf('number');
    expect(() => process.kill(childPid!, 0)).toThrow();
    await expectClean(cancelled);
  });

  it('fails closed as unsupported when the Weavon binary is missing at runtime', async () => {
    const pf = await processorFixture(makeDocx(['Missing binary test']), 'docx');
    const direct = await processWeavonDocumentText({
      ...pf.input,
      executable: '/fixture-missing-weavon',
    });
    expect(direct).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(pf.opened()).toBe(0);
    await expectClean(pf);

    vi.stubEnv('OPENKIT_WEAVON_EXECUTABLE', '/fixture-missing-weavon');
    const af = await artifactFixture(
      makeDocx(['Missing binary artifact']),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    const [source] = await prepareArtifactSourceInputs({
      workspaceRoot: af.workspaceRoot,
      artifacts: [af.artifact],
      assertCurrent: af.assertCurrent,
      admission: af.admission,
    });
    expect(source!.projection).toMatchObject({
      kind: 'descriptor',
      representationId: 'unavailable-weavon-plain-v1',
      availability: 'unavailable',
      ranges: [],
      truncated: true,
    });
    expect(JSON.parse(Buffer.from(source!.deliveredBytes).toString('utf8'))).toEqual({
      status: 'unavailable',
      reason: 'unsupported',
    });
    expect(source!.openRepresentation).toBeUndefined();
    const pkg = createWorkerContextPackageFiles({
      workspaceId: af.artifact.workspaceId,
      threadId: 'th_00000000-0000-7000-8000-0000000004fa',
      turnId: 'tu_00000000-0000-7000-8000-0000000004ff',
      workerRequestItemId: 'it_00000000-0000-7000-8000-0000000004ef',
      workerRequestBytes: 'Inspect unsupported artifact',
      includedItemIds: ['it_00000000-0000-7000-8000-0000000004ef'],
      contextBudgetTokens: 4096,
      materialSelections: [],
      sourceFiles: [source!],
    });
    await writeWorkerContextPackageFiles(af.workspaceRoot, pkg, { admission: af.admission });
  });

  it('blocks loopback resource fetches and local file/XXE includes under --sandbox', async () => {
    const secretDir = await mkdtemp(join(tmpdir(), 'weavon-sandbox-secret-'));
    roots.push(secretDir);
    const localSecretPath = join(secretDir, 'secret-canary.txt');
    await writeFile(localSecretPath, 'LOCAL_SANDBOX_CANARY_9911', 'utf8');

    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<p>REMOTE_SANDBOX_CANARY_8822</p>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected loopback TCP port.');
    try {
      const htmlWithIncludes = makeHtml(
        ['Visible body'],
        `<iframe src="http://127.0.0.1:${address.port}/secret-frame.html"></iframe><iframe src="${localSecretPath}"></iframe><iframe src="secret-canary.txt"></iframe>`
      );
      const htmlFixture = await processorFixture(htmlWithIncludes, 'html');
      const htmlResult = await processWeavonDocumentText(htmlFixture.input);
      expect(htmlResult.status).toBe('available');
      if (htmlResult.status !== 'available') throw new Error(htmlResult.reason);
      expect(hits).toEqual([]);
      expect(htmlResult.derivative.text).toBe('Visible body\n');
      expect(htmlResult.derivative.text).not.toContain('REMOTE_SANDBOX_CANARY_8822');
      expect(htmlResult.derivative.text).not.toContain('LOCAL_SANDBOX_CANARY_9911');
      await expectClean(htmlFixture);

      const xxeDocx = makeDocx(
        ['Safe docx text', '&xxe;'],
        `<!DOCTYPE doc [<!ENTITY xxe SYSTEM "file://${localSecretPath}">]>`
      );
      const docxFixture = await processorFixture(xxeDocx, 'docx');
      const docxResult = await processWeavonDocumentText(docxFixture.input);
      expect(JSON.stringify(docxResult)).not.toContain('LOCAL_SANDBOX_CANARY_9911');
      expect(JSON.stringify(docxResult)).not.toContain(secretDir);
      await expectClean(docxFixture);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(secretDir, { recursive: true, force: true });
    }
  });

  it('refuses an executable whose runtime SHA-256 does not match the platform pin before spawning', async () => {
    const manifest = JSON.parse(
      readFileSync(
        new URL('../../../../scripts/document-reader-tools.json', import.meta.url),
        'utf8'
      )
    ) as {
      weavon: {
        version: string;
        platforms: Record<'amd64' | 'arm64', { binarySha256: string }>;
      };
    };
    expect(WEAVON_PINNED_RELEASE.version).toBe(manifest.weavon.version);
    expect(WEAVON_PINNED_RELEASE.platforms.amd64.binarySha256).toBe(
      manifest.weavon.platforms.amd64.binarySha256
    );
    expect(WEAVON_PINNED_RELEASE.platforms.arm64.binarySha256).toBe(
      manifest.weavon.platforms.arm64.binarySha256
    );

    const fakeDir = await mkdtemp(join(tmpdir(), 'weavon-wrong-hash-'));
    roots.push(fakeDir);
    const fakeWeavon = join(fakeDir, 'weavon');
    await writeFile(
      fakeWeavon,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "weavon 0.3.0 (compatible with Pandoc 3.14)"; exit 0; fi\necho "FAKE_UNVERIFIED_EXEC"\n',
      'utf8'
    );
    await chmod(fakeWeavon, 0o755);

    const pf = await processorFixture(makeHtml(['Body']), 'html');
    const direct = await processWeavonDocumentText({ ...pf.input, executable: fakeWeavon });
    expect(direct).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(pf.opened()).toBe(0);
    expect(observations.launches).toHaveLength(0);
    await expectClean(pf);

    vi.stubEnv('OPENKIT_WEAVON_EXECUTABLE', fakeWeavon);
    const af = await artifactFixture(makeHtml(['Body']), 'text/html');
    const [source] = await prepareArtifactSourceInputs({
      workspaceRoot: af.workspaceRoot,
      artifacts: [af.artifact],
      assertCurrent: af.assertCurrent,
      admission: af.admission,
    });
    expect(source!.projection).toMatchObject({
      kind: 'descriptor',
      representationId: 'unavailable-weavon-plain-v1',
      availability: 'unavailable',
      ranges: [],
      truncated: true,
    });
    expect(JSON.parse(Buffer.from(source!.deliveredBytes).toString('utf8'))).toEqual({
      status: 'unavailable',
      reason: 'unsupported',
    });
    expect(source!.openRepresentation).toBeUndefined();
  });

  it('enforces the prlimit address-space ceiling and ignores substitute PATH/env launchers', async () => {
    const fakePrlimitDir = await mkdtemp(join(tmpdir(), 'weavon-fake-prlimit-'));
    roots.push(fakePrlimitDir);
    const fakePrlimit = join(fakePrlimitDir, 'prlimit');
    await writeFile(
      fakePrlimit,
      '#!/bin/sh\nwhile [ "$1" != "--" ] && [ $# -gt 0 ]; do shift; done\n[ "$1" = "--" ] && shift\nexec "$@"\n',
      'utf8'
    );
    await chmod(fakePrlimit, 0o755);
    vi.stubEnv('PATH', `${fakePrlimitDir}:${process.env.PATH ?? ''}`);
    vi.stubEnv('OPENKIT_PRLIMIT_EXECUTABLE', fakePrlimit);

    const f = await processorFixture(makeHtml(['Memory ceiling body']), 'html');
    const exceeded = await processWeavonDocumentText({
      ...f.input,
      limits: { memoryBytes: 512 * 1024 * 1024 },
    });
    expect(exceeded).toEqual({
      status: 'unavailable',
      reason: 'resource-limited',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(observations.launches.every((launch) => launch.command !== fakePrlimit)).toBe(true);
    await expectClean(f);

    observations.launches.length = 0;
    const missingPrlimit = await processorFixture(makeHtml(['No system prlimit']), 'html');
    expect(
      await processWeavonDocumentText({
        ...missingPrlimit.input,
        systemPrlimitPaths: ['/fixture-missing-prlimit'],
      })
    ).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(missingPrlimit.opened()).toBe(0);
    expect(observations.launches).toHaveLength(0);
    await expectClean(missingPrlimit);
  });

  it('refuses a verified binary when the executable or any ancestor directory is group- or other-writable', async () => {
    const ancestorDir = await mkdtemp(join(tmpdir(), 'weavon-writable-path-'));
    roots.push(ancestorDir);
    const binDir = join(ancestorDir, 'bin');
    await mkdir(binDir, { mode: 0o755 });
    const copiedWeavon = join(binDir, 'weavon');
    await copyFile(weavonBinary, copiedWeavon);

    // Group-writable binary in non-writable ancestors -> refused fail-closed (Artifact stays unsupported).
    await chmod(ancestorDir, 0o755);
    await chmod(binDir, 0o755);
    await chmod(copiedWeavon, 0o775);
    const writableFile = await processorFixture(makeHtml(['Writable binary']), 'html');
    expect(
      await processWeavonDocumentText({ ...writableFile.input, executable: copiedWeavon })
    ).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(writableFile.opened()).toBe(0);
    expect(observations.launches).toHaveLength(0);
    await expectClean(writableFile);

    vi.stubEnv('OPENKIT_WEAVON_EXECUTABLE', copiedWeavon);
    const af = await artifactFixture(makeHtml(['Writable binary artifact']), 'text/html');
    const [source] = await prepareArtifactSourceInputs({
      workspaceRoot: af.workspaceRoot,
      artifacts: [af.artifact],
      assertCurrent: af.assertCurrent,
      admission: af.admission,
    });
    expect(source!.projection).toMatchObject({
      kind: 'descriptor',
      representationId: 'unavailable-weavon-plain-v1',
      availability: 'unavailable',
    });
    expect(JSON.parse(Buffer.from(source!.deliveredBytes).toString('utf8'))).toEqual({
      status: 'unavailable',
      reason: 'unsupported',
    });

    // Non-writable binary in group-writable immediate parent -> refused fail-closed.
    await chmod(copiedWeavon, 0o755);
    await chmod(binDir, 0o775);
    const writableParent = await processorFixture(makeHtml(['Writable parent']), 'html');
    expect(
      await processWeavonDocumentText({ ...writableParent.input, executable: copiedWeavon })
    ).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(writableParent.opened()).toBe(0);
    await expectClean(writableParent);

    // Safe 0755/0755/0755 passes, then making parent world-writable invalidates cached trust immediately.
    await chmod(binDir, 0o755);
    const safeRun = await processorFixture(makeHtml(['Safe permissions']), 'html');
    expect(
      (await processWeavonDocumentText({ ...safeRun.input, executable: copiedWeavon })).status
    ).toBe('available');
    await expectClean(safeRun);

    await chmod(binDir, 0o757);
    const rechecked = await processorFixture(makeHtml(['World-writable after cache']), 'html');
    expect(
      await processWeavonDocumentText({ ...rechecked.input, executable: copiedWeavon })
    ).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    await expectClean(rechecked);

    // Non-writable file and immediate parent under a group-writable higher ancestor -> refused fail-closed.
    await chmod(binDir, 0o755);
    await chmod(ancestorDir, 0o775);
    const writableAncestor = await processorFixture(makeHtml(['Writable ancestor']), 'html');
    expect(
      await processWeavonDocumentText({ ...writableAncestor.input, executable: copiedWeavon })
    ).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(writableAncestor.opened()).toBe(0);
    await expectClean(writableAncestor);

    // Sticky bit on a non-root writable ancestor does not bypass the check; restoring 0755 succeeds.
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
      await chmod(ancestorDir, 0o1775);
      const nonRootSticky = await processorFixture(makeHtml(['Non-root sticky ancestor']), 'html');
      expect(
        await processWeavonDocumentText({ ...nonRootSticky.input, executable: copiedWeavon })
      ).toEqual({
        status: 'unavailable',
        reason: 'dependency-unavailable',
        complete: false,
        provesCompleteBodyAbsence: false,
      });
      expect(nonRootSticky.opened()).toBe(0);
      await expectClean(nonRootSticky);
    }

    await chmod(ancestorDir, 0o755);
    const restoredAncestor = await processorFixture(makeHtml(['Restored ancestor']), 'html');
    expect(
      (await processWeavonDocumentText({ ...restoredAncestor.input, executable: copiedWeavon }))
        .status
    ).toBe('available');
    await expectClean(restoredAncestor);
  });

  it('has fixed finite defaults matching the bounded processor budget', () => {
    expect(WEAVON_DOCUMENT_TEXT_LIMITS).toEqual({
      maxInputBytes: 67_108_864,
      maxOutputBytes: 2_097_152,
      memoryBytes: 2_147_483_648,
      wallTimeMs: 20_000,
    });
  });
});
