// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PDF_TEXT_LAYER_LIMITS,
  type PdfTextLayerSource,
  processPdfTextLayer,
} from './pdf-text-layer.js';
import { WEAVON_DOCUMENT_TEXT_LIMITS, WEAVON_PINNED_RELEASE } from './weavon-document-text.js';

// Observe production launches while retaining the real Node splitter child and sandboxed Weavon binary.
const observations = vi.hoisted(() => ({
  launches: [] as {
    command: string;
    args: string[];
    pid?: number;
    signal?: string | null;
    code?: number | null;
    env?: NodeJS.ProcessEnv;
    cwd?: string | URL;
  }[],
  withoutChild: false,
  onSplitter: undefined as ((pid: number | undefined) => void) | undefined,
}));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const command = String(args[0]);
      const argv = (args[1] as string[] | undefined) ?? [];
      const isSplitter = argv.some((arg) => /pdf-text-layer-child\.(ts|js)$/.test(arg));
      const child =
        observations.withoutChild && isSplitter
          ? actual.spawn('/fixture-missing-node', argv, args[2])
          : actual.spawn(...args);
      const entry = {
        command,
        args: [...argv],
        pid: child.pid,
        signal: null as string | null,
        env: args[2]?.env,
        cwd: args[2]?.cwd,
      };
      observations.launches.push(entry);
      child.on('close', (code, signal) => {
        entry.signal = signal;
        Object.assign(entry, { code });
      });
      if (isSplitter) observations.onSplitter?.(child.pid);
      return child;
    },
  };
});

const roots: string[] = [];
afterEach(async () => {
  observations.launches.length = 0;
  observations.onSplitter = undefined;
  observations.withoutChild = false;
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function sha(bytes: Uint8Array | string): string {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}

/** Assembles a valid PDF 1.4 with exact xref offsets from object dictionary buffers. */
function assemblePdf(objects: readonly Buffer[], infoObjectNumber?: number): Buffer {
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [0];
  let length = parts[0]!.length;
  for (const [i, object] of objects.entries()) {
    offsets.push(length);
    const body = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`),
      object,
      Buffer.from('\nendobj\n'),
    ]);
    parts.push(body);
    length += body.length;
  }
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
        .slice(1)
        .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
        .join(
          ''
        )}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R${infoObjectNumber === undefined ? '' : ` /Info ${infoObjectNumber} 0 R`} >>\nstartxref\n${length}\n%%EOF\n`
    )
  );
  return Buffer.concat(parts);
}

/** Produces exact xref offsets so parser recovery is not the fixture oracle. */
function pdf(pages: readonly string[], metadataTitle?: string): Buffer {
  const objects: Buffer[] = [];
  objects.push(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'));
  objects.push(
    Buffer.from(
      `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`
    )
  );
  objects.push(Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'));
  for (const page of pages) {
    const stream =
      page === '@scanned'
        ? Buffer.concat([
            Buffer.from('q 100 0 0 100 72 600 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID '),
            Buffer.from([255, 255, 255]),
            Buffer.from(' EI Q\n'),
          ])
        : Buffer.from(page ? `BT /F1 12 Tf 72 720 Td (${page}) Tj ET\n` : '');
    objects.push(
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`
      )
    );
    objects.push(
      Buffer.concat([
        Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
        stream,
        Buffer.from('\nendstream'),
      ])
    );
  }
  if (metadataTitle !== undefined) objects.push(Buffer.from(`<< /Title (${metadataTitle}) >>`));
  return assemblePdf(objects, metadataTitle === undefined ? undefined : objects.length);
}

/** Two-column page whose content stream draws the right column before the left column. */
function columnsPdf(): Buffer {
  const stream = Buffer.from(
    'BT /F1 12 Tf 320 720 Td (RIGHTCOLUMN) Tj ET\nBT /F1 12 Tf 72 720 Td (LEFTCOLUMN) Tj ET\n'
  );
  return assemblePdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Count 1 /Kids [4 0 R] >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>'
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
      stream,
      Buffer.from('\nendstream'),
    ]),
  ]);
}

/** Self-contained PDF with a /ToUnicode CMap mapping 86 Hiragana codepoints U+3041..U+3096. */
function hiraganaPdf(count = 86): Buffer {
  const cmapEntries: string[] = [];
  const hexCodes: string[] = [];
  for (let i = 0; i < count; i++) {
    const code = (i + 1).toString(16).padStart(2, '0');
    const unicode = (0x3041 + i).toString(16).padStart(4, '0');
    cmapEntries.push(`<${code}> <${unicode}>`);
    hexCodes.push(code);
  }
  const cmap = Buffer.from(
    `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<01> <ff>
endcodespacerange
${cmapEntries.length} beginbfchar
${cmapEntries.join('\n')}
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end\n`
  );
  const stream = Buffer.from(`BT /F1 12 Tf 72 720 Td <${hexCodes.join('')}> Tj ET\n`);
  return assemblePdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Count 1 /Kids [5 0 R] >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 4 0 R >>'),
    Buffer.concat([
      Buffer.from(`<< /Length ${cmap.length} >>\nstream\n`),
      cmap,
      Buffer.from('\nendstream'),
    ]),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 6 0 R >>'
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
      stream,
      Buffer.from('\nendstream'),
    ]),
  ]);
}

/** PDF containing an external file-specification include reference and a loopback URI image link. */
function sandboxProbePdf(canaryPath: string, loopbackUrl: string): Buffer {
  const escapedCanary = canaryPath
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
  const escapedUrl = loopbackUrl
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
  const stream = Buffer.from('BT /F1 12 Tf 72 720 Td (Sandbox benign body) Tj ET\n');
  return assemblePdf([
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Count 1 /Kids [4 0 R] >>'),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 6 0 R /Inc1 7 0 R >> >> /Annots [8 0 R] /Contents 5 0 R >>'
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
      stream,
      Buffer.from('\nendstream'),
    ]),
    Buffer.from(
      `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /F << /FS /URL /F (${escapedUrl}) >> /Length 0 >>\nstream\n\nendstream`
    ),
    Buffer.from(
      `<< /Type /XObject /Subtype /Form /BBox [0 0 10 10] /F << /Type /Filespec /F (${escapedCanary}) >> /Length 0 >>\nstream\n\nendstream`
    ),
    Buffer.from(
      `<< /Type /Annot /Subtype /Link /Rect [72 700 200 720] /A << /S /URI /URI (${escapedUrl}) >> >>`
    ),
  ]);
}

async function fixture(bytes: Buffer, chunkBytes = 17) {
  const root = await mkdtemp(join(tmpdir(), 'pdf-layer-test-'));
  roots.push(root);
  let reserved = 0;
  let opened = 0;
  const source: PdfTextLayerSource = {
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
    temporaryRoot: root,
    reserveTemporaryBytes(size: number) {
      reserved += size;
      let remaining = size;
      let held = true;
      return {
        recordWritten(bytes: bigint) {
          const count = Number(bytes);
          expect(count).toBeLessThanOrEqual(remaining);
          remaining -= count;
          reserved -= count;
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

async function expectClean(f: Awaited<ReturnType<typeof fixture>>) {
  expect(f.reserved()).toBe(0);
  expect(await readdir(f.root)).toEqual([]);
}

describe('isolated PDF text-layer representation', () => {
  it('binds real text extraction to exact pages, original bytes, processor and representation digests', async () => {
    const bytes = pdf(['Alpha exact one', 'Beta exact two']);
    const f = await fixture(bytes);
    const canonical = join(f.root, 'canonical.pdf');
    await writeFile(canonical, bytes);
    const result = await processPdfTextLayer(f.input);
    expect(result.status).toBe('available');
    if (result.status === 'unavailable') throw new Error(result.reason);
    const d = result.derivative;
    expect(d.source.originalDigest).toBe(sha(bytes));
    expect(d.processor).toMatchObject({
      id: 'weavon-pdf-text-layer-v1',
      weavonVersion: WEAVON_PINNED_RELEASE.version,
      configuration: {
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
    });
    expect(d.processor.splitterVersion).toMatch(/^\d+\.\d+/);
    expect(d.processor.nodeVersion).toBe(process.versions.node);
    expect(d.text).toBe('# Page 1\n\nAlpha exact one\n\n# Page 2\n\nBeta exact two\n\n');
    expect(d.representationDigest).toBe(sha(d.text));
    const representation = Buffer.from(d.text);
    expect(
      d.pages.map((page) => representation.subarray(page.startByte, page.endByte).toString())
    ).toEqual(['Alpha exact one\n', 'Beta exact two\n']);
    expect(d.pages.map((page) => [page.page, page.coordinateSpace])).toEqual([
      [1, 'representation-utf8'],
      [2, 'representation-utf8'],
    ]);
    expect(d.coverage).toEqual({
      kind: 'pdf-text-layer',
      complete: true,
      provesCompleteBodyAbsence: false,
      totalPages: 2,
      processedPages: 2,
      pagesWithoutText: [],
      reason: 'all-text-layer-pages',
    });
    expect(await readFile(canonical)).toEqual(bytes);
    await rm(canonical);
    await expectClean(f);

    const splitterLaunches = observations.launches.filter((launch) =>
      launch.args.some((arg) => /pdf-text-layer-child\.(ts|js)$/.test(arg))
    );
    const weavonConvertLaunches = observations.launches.filter(
      (launch) => launch.command.endsWith('/prlimit') && launch.args.includes('-f')
    );
    expect(splitterLaunches).toHaveLength(1);
    expect(weavonConvertLaunches).toHaveLength(2);
    const splitter = splitterLaunches[0]!;
    expect(splitter.env).toEqual({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' });
    expect(splitter.cwd).toBe('/');
    expect(splitter.args).toEqual([
      '--max-old-space-size=512',
      '--disallow-code-generation-from-strings',
      expect.stringMatching(/pdf-text-layer-child\.(ts|js)$/),
      expect.stringMatching(/input\.pdf$/),
      JSON.stringify(PDF_TEXT_LAYER_LIMITS),
    ]);
    for (const launch of weavonConvertLaunches) {
      expect(launch.env).toEqual({ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' });
      expect(launch.cwd).toBe('/');
      expect(launch.args).toEqual([
        `--as=${WEAVON_DOCUMENT_TEXT_LIMITS.memoryBytes}`,
        expect.stringMatching(/^--fsize=\d+$/),
        '--',
        expect.stringMatching(/weavon$/),
        '--sandbox',
        '--no-config',
        '--diagnostics=json',
        '-f',
        'pdf',
        '-t',
        'plain',
        '-o',
        expect.stringMatching(/page\.txt$/),
        expect.stringMatching(/page\.pdf$/),
      ]);
      expect(launch.args).not.toContain('--include-before-body');
    }
    expect(d.processor.resourceProfileDigest).toBe(
      sha(
        JSON.stringify({
          weavonVersion: d.processor.weavonVersion,
          splitterVersion: d.processor.splitterVersion,
          nodeVersion: d.processor.nodeVersion,
          configuration: d.processor.configuration,
          splitterInvocation: {
            command: process.execPath,
            arguments: splitter.args.map((arg) =>
              arg.endsWith('/input.pdf') ? '/private-source' : arg
            ),
            environment: splitter.env,
          },
          weavonInvocation: {
            command: 'prlimit',
            arguments: [
              `--as=${WEAVON_DOCUMENT_TEXT_LIMITS.memoryBytes}`,
              '--',
              'weavon',
              '--sandbox',
              '--no-config',
              '--diagnostics=json',
              '-f',
              'pdf',
              '-t',
              'plain',
              '-o',
              '/private-output',
              '/private-page',
            ],
            environment: { LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
          },
        })
      )
    );
  });

  it('reuses deterministic identity only for the same original and output-changing processor configuration', async () => {
    const f = await fixture(pdf(['Alpha']));
    const first = await processPdfTextLayer(f.input);
    const again = await processPdfTextLayer(f.input);
    const configurationChanged = await processPdfTextLayer({ ...f.input, limits: { maxPages: 1 } });
    const other = await fixture(pdf(['Beta']));
    const originalChanged = await processPdfTextLayer(other.input);
    for (const r of [first, again, configurationChanged, originalChanged])
      if (r.status === 'unavailable') throw new Error(r.reason);
    if (
      first.status === 'unavailable' ||
      again.status === 'unavailable' ||
      configurationChanged.status === 'unavailable' ||
      originalChanged.status === 'unavailable'
    )
      return;
    expect(first.derivative).toEqual(again.derivative);
    expect(first.derivative.processor.resourceProfileDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(first.derivative.processor.resourceProfileDigest).not.toBe(
      configurationChanged.derivative.processor.resourceProfileDigest
    );
    expect(first.derivative.cacheKey).not.toBe(configurationChanged.derivative.cacheKey);
    expect(first.derivative.representationId).not.toBe(
      configurationChanged.derivative.representationId
    );
    expect(first.derivative.cacheKey).not.toBe(originalChanged.derivative.cacheKey);
    expect(first.derivative.source.originalDigest).not.toBe(
      originalChanged.derivative.source.originalDigest
    );
    await expectClean(f);
    await expectClean(other);
  });

  it.each([['@scanned'], ['@scanned', 'Text layer']])(
    'reports scanned or mixed pages as incomplete without complete body absence: %j',
    async (...pages) => {
      const f = await fixture(pdf(pages));
      const result = await processPdfTextLayer(f.input);
      expect(result.status).toBe('incomplete');
      if (result.status === 'unavailable') throw new Error(result.reason);
      expect(result.derivative.coverage).toMatchObject({
        complete: false,
        pagesWithoutText: [1],
        reason: 'pages-without-text',
        provesCompleteBodyAbsence: false,
      });
      await expectClean(f);
    }
  );

  it('does not accept page-count or encryption fields forged inside private metadata', async () => {
    const f = await fixture(pdf(['One', 'Two'], 'PRIVATE_TITLE\nPages: 1\nEncrypted: yes\n'));
    const result = await processPdfTextLayer(f.input);
    expect(result.status).toBe('available');
    if (result.status === 'unavailable') throw new Error(result.reason);
    expect(result.derivative.coverage.totalPages).toBe(2);
    expect(result.derivative.text).not.toContain('PRIVATE_TITLE');
    await expectClean(f);
  });

  it('refuses passwordless encrypted originals even when an empty password permits their text to be read', async () => {
    const bytes = await readFile(
      new URL('./fixtures/pdf-text-layer/encrypted.pdf', import.meta.url)
    );
    const f = await fixture(bytes);
    expect(await processPdfTextLayer(f.input)).toEqual({
      status: 'unavailable',
      reason: 'encrypted',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    await expectClean(f);
  });

  it('reports exact processed pages when the page ceiling truncates extraction', async () => {
    const f = await fixture(pdf(['One', 'Two']));
    const result = await processPdfTextLayer({ ...f.input, limits: { maxPages: 1 } });
    expect(result.status).toBe('incomplete');
    if (result.status === 'unavailable') throw new Error(result.reason);
    expect(result.derivative.coverage).toMatchObject({
      totalPages: 2,
      processedPages: 1,
      reason: 'page-limit',
      complete: false,
    });
    expect(result.derivative.text).not.toContain('Two');
    await expectClean(f);
  });

  it.each([Buffer.from('malformed PRIVATE_CANARY'), pdf(['Text']).subarray(0, 200)])(
    'refuses malformed or truncated originals without body/error/path fallback',
    async (bytes) => {
      const f = await fixture(bytes);
      const result = await processPdfTextLayer(f.input);
      expect(result).toEqual({
        status: 'unavailable',
        reason: 'invalid-pdf',
        complete: false,
        provesCompleteBodyAbsence: false,
      });
      expect(JSON.stringify(result)).not.toContain(f.root);
      expect(JSON.stringify(result)).not.toContain('PRIVATE_CANARY');
      await expectClean(f);
    }
  );

  it('refuses text overflow in the real child and cleans staging', async () => {
    const f = await fixture(pdf(['x'.repeat(1000)]));
    const result = await processPdfTextLayer({ ...f.input, limits: { maxOutputBytes: 40 } });
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') throw new Error('expected bound');
    expect(result.reason).toBe('resource-limited');
    expect(observations.launches.length).toBeGreaterThanOrEqual(2);
    await expectClean(f);
  });

  it('cancels a real Node child and waits for exit before releasing staging', async () => {
    const f = await fixture(pdf(['Text']));
    const controller = new AbortController();
    let childPid: number | undefined;
    observations.onSplitter = (pid) => {
      childPid = pid;
      controller.abort();
    };
    expect(await processPdfTextLayer({ ...f.input, signal: controller.signal })).toMatchObject({
      status: 'unavailable',
      reason: 'cancelled',
    });
    expect(childPid).toBeTypeOf('number');
    expect(() => process.kill(childPid!, 0)).toThrow();
    await expectClean(f);
  });

  it('kills a stopped real child at the parent wall deadline', async () => {
    const f = await fixture(pdf(['Text']));
    observations.onSplitter = (pid) => {
      process.kill(pid!, 'SIGSTOP');
    };
    const started = Date.now();
    expect(await processPdfTextLayer({ ...f.input, limits: { wallTimeMs: 400 } })).toEqual({
      status: 'unavailable',
      reason: 'resource-limited',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    const splitterLaunch = observations.launches.find((launch) =>
      launch.args.some((arg) => /pdf-text-layer-child\.(ts|js)$/.test(arg))
    );
    expect(splitterLaunch).toBeDefined();
    expect(splitterLaunch!.signal).toBe('SIGKILL');
    expect(Date.now() - started).toBeLessThan(2000);
    await expectClean(f);
  });

  it('bounds stalled source reads by wall time and cancellation', async () => {
    const f = await fixture(pdf(['Text']));
    const started = Date.now();
    const result = await processPdfTextLayer({
      ...f.input,
      source: {
        ...f.input.source,
        async *open() {
          await new Promise(() => {});
          yield Buffer.alloc(0);
        },
      },
      limits: { wallTimeMs: 250 },
    });
    expect(result.status).toBe('unavailable');
    if (result.status !== 'unavailable') throw new Error('expected wall limit');
    expect(result.reason).toBe('resource-limited');
    expect(Date.now() - started).toBeLessThan(2000);
    await expectClean(f);
  });

  it('refuses oversize input before opening, reserves before staging, and rejects source digest drift', async () => {
    const f = await fixture(pdf(['Text']));
    expect(await processPdfTextLayer({ ...f.input, limits: { maxInputBytes: 1 } })).toMatchObject({
      status: 'unavailable',
      reason: 'resource-limited',
    });
    expect(f.opened()).toBe(0);
    expect(
      await processPdfTextLayer({
        ...f.input,
        limits: { maxInputBytes: PDF_TEXT_LAYER_LIMITS.maxInputBytes + 1 },
      })
    ).toMatchObject({ status: 'unavailable', reason: 'invalid-limits' });
    expect(f.opened()).toBe(0);
    expect(
      await processPdfTextLayer({
        ...f.input,
        reserveTemporaryBytes() {
          throw new Error('PRIVATE_CAPACITY');
        },
      })
    ).toMatchObject({ status: 'unavailable', reason: 'resource-limited' });
    expect(f.opened()).toBe(0);
    expect(
      await processPdfTextLayer({
        ...f.input,
        source: { ...f.input.source, originalDigest: `sha256:${'0'.repeat(64)}` },
      })
    ).toMatchObject({ status: 'unavailable', reason: 'source-changed' });
    await expectClean(f);
  });

  it('fails closed without a representation when the Node child or Weavon binary cannot run', async () => {
    const f = await fixture(pdf(['Text']));
    observations.withoutChild = true;
    const result = await processPdfTextLayer(f.input);
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    await expectClean(f);

    observations.withoutChild = false;
    const missingWeavon = await fixture(pdf(['Text']));
    expect(
      await processPdfTextLayer({
        ...missingWeavon.input,
        executable: '/fixture-missing-weavon',
      })
    ).toEqual({
      status: 'unavailable',
      reason: 'dependency-unavailable',
      complete: false,
      provesCompleteBodyAbsence: false,
    });
    expect(missingWeavon.opened()).toBe(0);
    await expectClean(missingWeavon);
  });

  it('extracts two-column pages in visual reading order rather than raw stream order', async () => {
    const f = await fixture(columnsPdf());
    const result = await processPdfTextLayer(f.input);
    expect(result.status).toBe('available');
    if (result.status === 'unavailable') throw new Error(result.reason);
    const rep = Buffer.from(result.derivative.text);
    const page1 = result.derivative.pages[0]!;
    expect(rep.subarray(page1.startByte, page1.endByte).toString('utf8')).toBe(
      'LEFTCOLUMN RIGHTCOLUMN\n'
    );
    await expectClean(f);
  });

  it('preserves exact Hiragana character counts and multi-byte UTF-8 page locators', async () => {
    const f = await fixture(hiraganaPdf(86));
    const result = await processPdfTextLayer(f.input);
    expect(result.status).toBe('available');
    if (result.status === 'unavailable') throw new Error(result.reason);
    const rep = Buffer.from(result.derivative.text);
    const page1 = result.derivative.pages[0]!;
    const slice = rep.subarray(page1.startByte, page1.endByte).toString('utf8');
    const hiragana = slice.match(/[\u3040-\u309f]/gu) ?? [];
    expect(hiragana).toHaveLength(86);
    expect(page1.endByte - page1.startByte).toBe(Buffer.byteLength(slice, 'utf8'));
    expect(page1.endByte - page1.startByte).toBeGreaterThan(86);
    await expectClean(f);
  });

  it('enforces the 64-page default ceiling while preserving exact totalPages', async () => {
    const f = await fixture(pdf(Array.from({ length: 70 }, (_, i) => `Page marker ${i + 1}`)));
    const result = await processPdfTextLayer(f.input);
    expect(result.status).toBe('incomplete');
    if (result.status === 'unavailable') throw new Error(result.reason);
    expect(result.derivative.coverage).toEqual({
      kind: 'pdf-text-layer',
      complete: false,
      provesCompleteBodyAbsence: false,
      totalPages: 70,
      processedPages: 64,
      pagesWithoutText: [],
      reason: 'page-limit',
    });
    expect(result.derivative.pages).toHaveLength(64);
    const rep = Buffer.from(result.derivative.text);
    expect(
      rep
        .subarray(result.derivative.pages[0]!.startByte, result.derivative.pages[0]!.endByte)
        .toString()
    ).toBe('Page marker 1\n');
    expect(
      rep
        .subarray(result.derivative.pages[63]!.startByte, result.derivative.pages[63]!.endByte)
        .toString()
    ).toBe('Page marker 64\n');
    expect(result.derivative.text).not.toContain('Page marker 65');
    await expectClean(f);
  });

  it('blocks external file includes and loopback image fetches under --sandbox', async () => {
    const sandboxDir = await mkdtemp(join(tmpdir(), 'pdf-sandbox-probe-'));
    roots.push(sandboxDir);
    const canaryPath = join(sandboxDir, 'canary.txt');
    await writeFile(canaryPath, 'PRIVATE_INCLUDE_CANARY', 'utf8');

    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end('canary-image');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP port.');
    const loopbackUrl = `http://127.0.0.1:${address.port}/leak.png`;

    try {
      const f = await fixture(sandboxProbePdf(canaryPath, loopbackUrl));
      const result = await processPdfTextLayer(f.input);
      expect(result.status).toBe('available');
      if (result.status === 'unavailable') throw new Error(result.reason);
      expect(result.derivative.text).toContain('Sandbox benign body');
      expect(result.derivative.text).not.toContain('PRIVATE_INCLUDE_CANARY');
      expect(requests).toBe(0);
      const convertLaunches = observations.launches.filter(
        (launch) => launch.command.endsWith('/prlimit') && launch.args.includes('-f')
      );
      expect(convertLaunches).toHaveLength(1);
      expect(convertLaunches[0]!.args).toContain('--sandbox');
      expect(convertLaunches[0]!.args).toContain('--no-config');
      expect(convertLaunches[0]!.args).not.toContain('--include-before-body');
      await expectClean(f);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('has fixed finite defaults independent of model and upload limits', () => {
    expect(PDF_TEXT_LAYER_LIMITS).toEqual({
      maxInputBytes: 67_108_864,
      maxOutputBytes: 2_097_152,
      maxPages: 64,
      heapBytes: 536_870_912,
      wallTimeMs: 20_000,
    });
  });
});
