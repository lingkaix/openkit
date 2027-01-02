import { readFileSync } from 'node:fs';
import { allocateEntityId, PROTOCOL_VERSION as CURRENT_PROTOCOL } from '@openkit/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createCoreClient as createClient } from './client.js';
import { ApiCallError, ProtocolValidationError } from './errors.js';

const originals = JSON.parse(
  readFileSync(new URL('../../../tests/fixtures/large-context/cases.json', import.meta.url), 'utf8')
).originals as Array<{
  id: string;
  patternHex: string;
  repeats: number;
  size: number;
  sha256: string;
}>;
const original = originals.find((entry) => entry.id === 'binary-invalid-utf8')!;
const bytes = Buffer.from(original.patternHex.repeat(original.repeats), 'hex');
const workspaceId = allocateEntityId('ws');
const artifactId = allocateEntityId('ar');
const metadata = {
  workspaceId,
  requestId: 'raw-import-request',
  title: 'An original + file.bin',
  mediaType: 'application/octet-stream',
  byteLength: original.size,
  contentDigest: original.sha256,
};
const selector = { workspaceId, artifactId, artifactVersion: 3 };

/** Uses fixed producer metadata, independent of the client parser. */
function downloadHeaders(): Record<string, string> {
  return {
    'content-type': 'application/octet-stream',
    'content-length': String(original.size),
    'x-openkit-byte-length': String(original.size),
    'x-openkit-content-digest': original.sha256,
  };
}

describe('Artifact binary client bindings', () => {
  it('streams a next version with exact selectors, JSON summary and retained request identity', async () => {
    const threadId = allocateEntityId('th');
    const turnId = allocateEntityId('tu');
    const actor = { kind: 'user', id: allocateEntityId('usr') };
    const recordedAt = '2026-10-17T00:01:00.000Z';
    const input = {
      ...metadata,
      artifactId,
      threadId,
      expectedArtifactVersion: 1,
      summary: 'literal null + "quoted"\r\n',
    };
    const accepted = {
      artifact: {
        id: artifactId,
        workspaceId,
        threadId: null,
        turnId: null,
        kind: 'file',
        title: input.title,
        status: 'ready',
        summary: input.summary,
        version: 2,
        content: { format: 'file', mediaType: input.mediaType, byteLength: input.byteLength },
        contentDigest: input.contentDigest,
        lastMutationRequestId: input.requestId,
        origin: {
          kind: 'imported',
          sourceKind: 'direct-import',
          sourceId: 'first-import',
          sourceDigest: `sha256:${'a'.repeat(64)}`,
          actor,
          requestId: 'first-import',
          recordedAt: '2026-10-17T00:00:00.000Z',
        },
        createdAt: '2026-10-17T00:00:00.000Z',
        updatedAt: recordedAt,
      },
      version: {
        artifactId,
        workspaceId,
        artifactVersion: 2,
        parentVersion: 1,
        title: input.title,
        summary: input.summary,
        contentDigest: input.contentDigest,
        actor,
        threadId,
        turnId,
        requestId: input.requestId,
        recordedAt,
      },
    };
    const body = new Blob([bytes]);
    const fetcher = vi.fn<typeof fetch>(async (urlValue, init) => {
      const url = new URL(String(urlValue));
      expect(url.pathname).toBe('/api/app/operations/artifact.version-file-commit');
      expect(init?.body).toBe(body);
      expect(new Headers(init?.headers).get('x-openkit-request-id')).toBe(input.requestId);
      expect(Object.fromEntries(url.searchParams)).toEqual({
        workspaceId,
        artifactId,
        threadId,
        title: input.title,
        mediaType: input.mediaType,
        byteLength: String(input.byteLength),
        contentDigest: input.contentDigest,
        expectedArtifactVersion: '1',
        summary: JSON.stringify(input.summary),
      });
      expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(bytes);
      return Response.json(accepted, { status: 201 });
    });
    const client = createCoreClient({ baseUrl: 'http://127.0.0.1', fetch: fetcher });
    expect(await client.artifactFiles.commitVersion(input, body)).toEqual(accepted);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each(originals.filter((entry) => ['empty', 'binary-invalid-utf8'].includes(entry.id)))(
    'imports the exact $id body with bounded query metadata and a separate request identity',
    async (entry) => {
      const body = new Blob([Buffer.from(entry.patternHex.repeat(entry.repeats), 'hex')]);
      const fetcher = vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe('/api/app/operations/artifact.import');
        expect(init?.method).toBe('POST');
        expect(init?.body).toBe(body);
        expect(init?.credentials).toBe('include');
        expect(init).toMatchObject({ duplex: 'half' });
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer retained-auth');
        expect(headers.get('content-type')).toBe('application/octet-stream');
        expect(headers.get('x-openkit-request-id')).toBe(metadata.requestId);
        expect(Object.fromEntries(url.searchParams)).toEqual({
          workspaceId: metadata.workspaceId,
          title: metadata.title,
          mediaType: metadata.mediaType,
          byteLength: String(entry.size),
          contentDigest: entry.sha256,
        });
        expect(Buffer.from(await new Response(init?.body).arrayBuffer())).toEqual(
          Buffer.from(entry.patternHex.repeat(entry.repeats), 'hex')
        );
        return Response.json({ artifactId, artifactVersion: 1 }, { status: 201 });
      });
      const client = createCoreClient({
        baseUrl: 'http://127.0.0.1',
        headers: { authorization: 'Bearer retained-auth' },
        fetch: fetcher,
      });
      await expect(
        client.artifactFiles.import(
          { ...metadata, byteLength: entry.size, contentDigest: entry.sha256 },
          body
        )
      ).resolves.toEqual({ artifactId, artifactVersion: 1 });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  );

  it.each(['admission', 'upload', 'upload refusal'])(
    'sign-out cancels an Artifact import during %s',
    async (stage) => {
      let uploads = 0;
      let observed: AbortSignal | null | undefined;
      let signingOut = false;
      const fetcher: typeof fetch = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === '/api/auth/sign-out') return Response.json({ success: true });
        const admission = path === '/api/meta';
        if (!admission) uploads++;
        if (!signingOut && admission === (stage === 'admission')) {
          signingOut = true;
          observed = init?.signal;
          await client.auth.email.signOut();
        }
        if (admission)
          return Response.json({
            protocolVersion: CURRENT_PROTOCOL,
            capabilities: [],
            eventFamilies: [],
          });
        if (stage === 'upload refusal')
          return Response.json(
            {
              protocolVersion: CURRENT_PROTOCOL,
              code: 'workspace_access_denied',
              message: 'Workspace access denied.',
            },
            { status: 403 }
          );
        return Response.json({ artifactId, artifactVersion: 1 }, { status: 201 });
      };
      const client = createClient({ baseUrl: 'http://127.0.0.1', fetch: fetcher });
      await expect(client.artifactFiles.import(metadata, bytes)).rejects.toMatchObject({
        name: 'AbortError',
      });
      expect(observed?.aborted).toBe(true);
      expect(uploads).toBe(stage === 'admission' ? 0 : 1);
    }
  );

  it('keeps download lazy, preserves invalid UTF-8 bytes, and pins the requested version', async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(bytes.subarray(0, 2));
          controller.enqueue(bytes.subarray(2));
          controller.close();
        },
      },
      { highWaterMark: 0 }
    );
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      headers: { authorization: 'Bearer current-auth' },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        expect(url.pathname).toBe('/api/app/operations/artifact.download');
        expect(Object.fromEntries(url.searchParams)).toEqual({
          workspaceId,
          artifactId,
          artifactVersion: '3',
        });
        expect(init?.method).toBe('GET');
        expect(init?.body).toBeUndefined();
        expect(init?.credentials).toBe('include');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer current-auth');
        return new Response(body, { headers: downloadHeaders() });
      },
    });
    const result = await client.artifactFiles.download(selector);
    expect(pulls).toBe(0);
    expect(result).toEqual({
      body,
      byteLength: original.size,
      mediaType: metadata.mediaType,
      contentDigest: original.sha256,
    });
    expect(Buffer.from(await new Response(result.body).arrayBuffer())).toEqual(bytes);
    expect(pulls).toBe(1);
    expect(client.artifactFiles.browserDownloadUrl(selector)).toBe(
      `http://127.0.0.1/api/app/operations/artifact.download?workspaceId=${workspaceId}&artifactId=${artifactId}&artifactVersion=3`
    );
  });

  it.each([
    ['content-length', '-1'],
    ['content-length', '06'],
    ['content-length', '1.5'],
    ['content-length', '9007199254740992'],
    ['content-length', String(original.size + 1)],
    ['x-openkit-byte-length', '-1'],
    ['x-openkit-byte-length', '06'],
    ['x-openkit-byte-length', '1.5'],
    ['x-openkit-byte-length', '9007199254740992'],
    ['x-openkit-content-digest', null],
    ['x-openkit-content-digest', 'sha256:bad'],
    ['x-openkit-content-digest', original.sha256.toUpperCase()],
    ['content-type', null],
  ])(
    'refuses download metadata %s=%s and cancels the unread response body',
    async (name, value) => {
      const cancel = vi.fn();
      const headers = new Headers(downloadHeaders());
      // A wrong length stands alone, so that no comparison with the other header can refuse it.
      if (name === 'content-length' && value !== String(original.size + 1))
        headers.delete('x-openkit-byte-length');
      if (name === 'x-openkit-byte-length') headers.delete('content-length');
      if (value === null) headers.delete(name!);
      else headers.set(name!, value);
      const client = createCoreClient({
        baseUrl: 'http://127.0.0.1',
        fetch: async () =>
          new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }), { headers }),
      });
      await expect(client.artifactFiles.download(selector)).rejects.toBeInstanceOf(
        ProtocolValidationError
      );
      expect(cancel).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ['a stored byte-length header only', { 'x-openkit-byte-length': String(original.size) }],
    ['a content-length only from an older origin', { 'content-length': String(original.size) }],
    [
      'equal content-length and stored byte-length',
      { 'content-length': String(original.size), 'x-openkit-byte-length': String(original.size) },
    ],
    [
      'an encoded content-length beside the stored byte-length',
      {
        'content-length': String(original.size + 7),
        'x-openkit-byte-length': String(original.size),
        'content-encoding': 'gzip',
      },
    ],
  ])('accepts a complete download response carrying %s', async (_label, extraHeaders) => {
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: async () =>
        new Response(bytes, {
          headers: {
            'content-type': 'application/octet-stream',
            'x-openkit-content-digest': original.sha256,
            ...extraHeaders,
          },
        }),
    });
    const result = await client.artifactFiles.download(selector);
    expect(result.byteLength).toBe(original.size);
    expect(result.contentDigest).toBe(original.sha256);
    expect(Buffer.from(await new Response(result.body).arrayBuffer())).toEqual(bytes);
  });

  it('refuses a download without any byte length and cancels the unread response body', async () => {
    const cancel = vi.fn();
    const headers = new Headers(downloadHeaders());
    headers.delete('content-length');
    headers.delete('x-openkit-byte-length');
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: async () =>
        new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }), { headers }),
    });
    await expect(client.artifactFiles.download(selector)).rejects.toBeInstanceOf(
      ProtocolValidationError
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('refuses an encoded content-length as the stored byte length and cancels the unread response body', async () => {
    const cancel = vi.fn();
    const headers = new Headers(downloadHeaders());
    headers.delete('x-openkit-byte-length');
    headers.set('content-encoding', 'gzip');
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: async () =>
        new Response(new ReadableStream({ cancel }, { highWaterMark: 0 }), { headers }),
    });
    await expect(client.artifactFiles.download(selector)).rejects.toBeInstanceOf(
      ProtocolValidationError
    );
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('refuses a successful response without a readable original', async () => {
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: async () => new Response(null, { headers: downloadHeaders() }),
    });
    await expect(client.artifactFiles.download(selector)).rejects.toBeInstanceOf(
      ProtocolValidationError
    );
  });

  it('rejects oversized encoded metadata before upload', () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createCoreClient({ baseUrl: 'http://127.0.0.1', fetch: fetcher });
    expect(() =>
      client.artifactFiles.import({ ...metadata, title: '界'.repeat(1024) }, bytes)
    ).toThrow(ProtocolValidationError);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('rejects oversized commitVersion encoded metadata before upload and preserves API refusals', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const client = createCoreClient({ baseUrl: 'http://127.0.0.1', fetch: fetcher });
    const commitInput = {
      ...metadata,
      artifactId,
      threadId: allocateEntityId('th'),
      expectedArtifactVersion: 1,
      summary: 'updated version',
    };
    expect(() =>
      client.artifactFiles.commitVersion({ ...commitInput, summary: '界'.repeat(3000) }, bytes)
    ).toThrow(ProtocolValidationError);
    expect(fetcher).not.toHaveBeenCalled();

    const refusingClient = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: async () =>
        Response.json(
          {
            protocolVersion: CURRENT_PROTOCOL,
            code: 'artifact_version_conflict',
            message: 'Artifact version conflict.',
          },
          { status: 409 }
        ),
    });
    await expect(
      refusingClient.artifactFiles.commitVersion(commitInput, bytes)
    ).rejects.toMatchObject({
      name: ApiCallError.name,
      status: 409,
      code: 'artifact_version_conflict',
    });
  });

  it('validates the accepted import response instead of inventing a usable version', async () => {
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: async () => Response.json({ artifactId, artifactVersion: 2 }, { status: 201 }),
    });
    await expect(client.artifactFiles.import(metadata, bytes)).rejects.toBeInstanceOf(
      ProtocolValidationError
    );
  });

  it.each(['import', 'download'] as const)(
    'preserves the %s API refusal without treating it as file content',
    async (binding) => {
      const client = createCoreClient({
        baseUrl: 'http://127.0.0.1',
        fetch: async () =>
          Response.json(
            {
              protocolVersion: '0.5.0',
              code: 'workspace_access_denied',
              message: 'Workspace access denied.',
            },
            { status: 403 }
          ),
      });
      const request =
        binding === 'import'
          ? client.artifactFiles.import(metadata, bytes)
          : client.artifactFiles.download(selector);
      await expect(request).rejects.toBeInstanceOf(ApiCallError);
      await expect(request).rejects.toMatchObject({ status: 403, code: 'workspace_access_denied' });
    }
  );

  it('forwards caller AbortSignal cancellation to GET artifact downloads', async () => {
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const client = createCoreClient({
      baseUrl: 'http://127.0.0.1',
      fetch: (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          observedSignal = init?.signal ?? undefined;
          observedSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('aborted', 'AbortError')),
            { once: true }
          );
        }),
    });
    const pending = client.artifactFiles.download(selector, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(observedSignal?.aborted).toBe(true);
  });
});

/** Supplies current metadata without consuming the command fixture's response sequence. */
function createCoreClient(options: Parameters<typeof createClient>[0]) {
  const fetcher = options.fetch ?? globalThis.fetch;
  return createClient({
    ...options,
    fetch: (input, init) =>
      new URL(String(input)).pathname === '/api/meta'
        ? Promise.resolve(
            Response.json({
              protocolVersion: CURRENT_PROTOCOL,
              capabilities: [],
              eventFamilies: [],
            })
          )
        : fetcher(input, init),
  });
}
