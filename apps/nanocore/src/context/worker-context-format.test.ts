import { createHash } from 'node:crypto';
import { canonicalJsonText } from '@openkit/protocol';
import { expect, it } from 'vitest';
import {
  createWorkerContextPackageFiles,
  createWorkerContextPackageTrace,
  parseWorkerContextPackageTrace,
  serializeWorkerContextPackageTrace,
} from './worker-context-package.js';

function hash(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

function currentPackage() {
  const workerRequestItemId = 'it_00000000-0000-7a3c-ae74-d9d096838a5d';
  const packageFiles = createWorkerContextPackageFiles({
    workspaceId: 'ws_00000000-0000-7990-bde7-4411160ea0db',
    threadId: 'th_00000000-0000-7ba9-ab4a-4397e62aa2e5',
    turnId: 'tu_00000000-0000-7000-8000-0000000003fb',
    workerRequestItemId,
    workerRequestBytes: 'Summarize the attached note.',
    includedItemIds: [workerRequestItemId],
    contextBudgetTokens: 4096,
    materialSelections: [],
  });
  const trace = createWorkerContextPackageTrace({
    packageFiles,
    agentSessionId: 'as_00000000-0000-77fe-a8c9-41ee91fa0b94',
    packageSnapshotId: 'snapshot',
    requestId: 'req_context',
    goalId: null,
    taskId: null,
    excludedItems: [],
  });
  const manifest = Buffer.from(
    packageFiles.files.find((file) => file.path === 'package.json')!.bytes
  );
  return { manifest, trace, root: packageFiles.packageRootDigest };
}

it('keeps v1 manifest, inventory root, trace identifier and metadata bytes for a current writer', () => {
  const { manifest, trace, root } = currentPackage();
  const metadata = serializeWorkerContextPackageTrace(trace);
  const { contextPackageDigest, ...body } = trace;
  // Captured from the v1 writer before switching the hash input encoder.
  expect({
    manifest: hash(manifest),
    root,
    contextPackageDigest,
    metadata: hash(metadata),
  }).toEqual({
    manifest: 'f2347a6ca246329707f4af86f4ee0a955b4e866dfc4a87a5a9492e15e363fa3c',
    root: 'sha256:c8d5176316f0ff96349adb4f093e4a76dac33da96466d321b15b77804203b250',
    contextPackageDigest:
      'ctxpkg_sha256_1081c0f2271b88873b65ae0b0529272f48448acb30f5df95199a136bbbf83b2d',
    metadata: 'a9ab7aaa91077f2aa81b90e073176b682dfdde9d74e399a352ecfce8b0da09fb',
  });
  expect(manifest.toString()).toBe(canonicalJsonText(JSON.parse(manifest.toString())));
  expect(root).toBe(`sha256:${hash(canonicalJsonText(trace.fileInventory))}`);
  expect(contextPackageDigest).toBe(`ctxpkg_sha256_${hash(canonicalJsonText(body))}`);
  expect(parseWorkerContextPackageTrace(JSON.parse(metadata), manifest)).toEqual(trace);
});

it.each([false, true])(
  'verifies integer-like additive keys in trace metadata with extended manifest %s',
  (extendedManifest) => {
    const { manifest, trace } = currentPackage();
    const annotation = { '2': 'two', '10': 'ten' };
    const bytes = extendedManifest
      ? Buffer.from(canonicalJsonText({ ...JSON.parse(manifest.toString()), annotation }))
      : manifest;
    const { contextPackageDigest: _original, ...body } = trace;
    const extended = {
      ...body,
      annotation,
      fileInventory: body.fileInventory.map((file) =>
        file.path === 'package.json'
          ? { ...file, byteLength: bytes.length, contentDigest: `sha256:${hash(bytes)}` }
          : file
      ),
    };
    const contextPackageDigest = `ctxpkg_sha256_${hash(canonicalJsonText(extended))}`;
    const metadata = {
      ...JSON.parse(serializeWorkerContextPackageTrace(trace)),
      annotation,
      contextPackageDigest,
    };
    const parsed = parseWorkerContextPackageTrace(metadata, bytes);
    expect(parsed.contextPackageDigest).toBe(contextPackageDigest);
    expect(serializeWorkerContextPackageTrace(parsed)).toBe(canonicalJsonText(metadata));
    expect(() =>
      parseWorkerContextPackageTrace(
        { ...metadata, annotation: { ...annotation, '10': 'changed' } },
        bytes
      )
    ).toThrow(/digest mismatch/);
  }
);
