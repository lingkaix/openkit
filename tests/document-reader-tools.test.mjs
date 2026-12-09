import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { documentReaderPins, installDocumentReader } from '../scripts/install-document-reader.mjs';

test('document reader manifest pins literal multi-arch Linux musl archives with full SHA-256 digests', () => {
  const pins = documentReaderPins();
  const weavon = pins.weavon;
  assert.ok(weavon, 'weavon pin is present');
  assert.match(weavon.version, /^\d+\.\d+\.\d+$/u);
  assert.ok(Number.isFinite(Date.parse(weavon.publishedAt)), 'publishedAt is an ISO timestamp');
  for (const platform of ['amd64', 'arm64']) {
    const asset = weavon.platforms?.[platform];
    assert.ok(asset, `weavon pins ${platform}`);
    assert.equal(new URL(asset.url).protocol, 'https:');
    assert.doesNotMatch(asset.url, /(?:latest|nightly|canary|\{[^}]*\})/iu);
    assert.match(asset.sha256, /^[a-f0-9]{64}$/u);
    assert.match(asset.binarySha256, /^[a-f0-9]{64}$/u);
    assert.match(asset.member, /^weavon-v\d+\.\d+\.\d+-[a-z0-9_-]+\/weavon$/u);
  }
});

test('installer reuses verifyToolDownload and refuses altered bytes before creating destination', async (t) => {
  const source = readFileSync(
    new URL('../scripts/install-document-reader.mjs', import.meta.url),
    'utf8'
  );
  assert.match(
    source,
    /import\s*\{\s*verifyToolDownload\s*\}\s*from\s*['"]\.\/install-security-tools\.mjs['"]/u
  );
  const root = mkdtempSync(join(tmpdir(), 'openkit-document-reader-test-'));
  const destination = join(root, 'bin');
  const requested = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    requested.push(String(url));
    const bytes = new TextEncoder().encode('altered weavon archive bytes');
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer };
  });
  try {
    await assert.rejects(
      installDocumentReader({ directory: destination, architecture: 'x64' }),
      /checksum mismatch/u
    );
    assert.deepEqual(requested, [documentReaderPins().weavon.platforms.amd64.url]);
    assert.equal(existsSync(join(destination, 'weavon')), false);
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('installer refuses unsupported architectures and bad HTTP responses without writing files', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'openkit-document-reader-err-'));
  const destination = join(root, 'bin');
  let fetched = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetched += 1;
    return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
  });
  try {
    await assert.rejects(
      installDocumentReader({ directory: destination, architecture: 'ia32' }),
      /Unsupported document reader/u
    );
    assert.equal(fetched, 0);
    await assert.rejects(
      installDocumentReader({ directory: destination, architecture: 'arm64' }),
      /download failed \(503\)/u
    );
    assert.equal(fetched, 1);
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
