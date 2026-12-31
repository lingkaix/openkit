import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { extract } from 'tar-stream';
import { describe, expect, it } from 'vitest';
import { assertWorkspaceArchiveFilePath, workspaceArchiveHeader } from './workspace-archive.js';

/** Decodes actual emitted framing with the existing standard TAR dependency. */
async function readEntry(
  path: string,
  type: 'file' | 'directory',
  content = Buffer.alloc(0),
  mode?: number
) {
  const archive = extract();
  const padding = Buffer.alloc((512 - (content.length % 512)) % 512);
  const feeding = pipeline(
    Readable.from([
      workspaceArchiveHeader(path, type, content.length, mode),
      content,
      padding,
      Buffer.alloc(1024),
    ]),
    archive
  );
  const entries: {
    path: string;
    type: string | null;
    content: Buffer;
    mode: number | undefined;
  }[] = [];
  for await (const stream of archive) {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
    }
    entries.push({
      path: stream.header.name,
      type: stream.header.type ?? null,
      content: Buffer.concat(chunks),
      mode: stream.header.mode,
    });
  }
  await feeding;
  return entries;
}

describe('Workspace archive PAX paths', () => {
  it.each([
    `workspace-files/knowledge/pages/${'a'.repeat(130)}.md`,
    `workspace-files/knowledge/pages/${'é'.repeat(70)}.md`,
    `workspace-files/knowledge/pages/${'a/'.repeat(140)}page.md`,
    `workspace-files/knowledge/pages/${'a/'.repeat(480)}page.md`,
  ])('writes a standard PAX path for %s', async (path) => {
    expect(() => assertWorkspaceArchiveFilePath(path)).not.toThrow();
    const header = workspaceArchiveHeader(path, 'file', 8);
    expect(header[156]).toBe('x'.charCodeAt(0));
    expect(header.length % 512).toBe(0);
    expect(await readEntry(path, 'file', Buffer.from('Portable'))).toEqual([
      { path, type: 'file', content: Buffer.from('Portable'), mode: 0o644 },
    ]);
  });

  it('preserves a long derived directory and its directory type', async () => {
    const path = `workspace-files/knowledge/pages/${'a'.repeat(130)}/`;
    expect(await readEntry(path, 'directory')).toEqual([
      { path, type: 'directory', content: Buffer.alloc(0), mode: 0o755 },
    ]);
  });

  it.each([
    ['manifest.json', 'file', undefined, 0o644],
    ['workspace-files/knowledge/pages/', 'directory', undefined, 0o755],
    [
      `workspace-files/knowledge/pages/${'a'.repeat(60)}/${'b'.repeat(60)}.md`,
      'file',
      0o600,
      0o600,
    ],
  ] as const)(
    'writes one plain header with type and mode for %s',
    async (path, type, mode, read) => {
      const content = Buffer.from(type === 'file' ? 'Portable' : '');
      expect(workspaceArchiveHeader(path, type, content.length, mode)).toHaveLength(512);
      expect(await readEntry(path, type, content, mode)).toEqual([
        { path, type, content, mode: read },
      ]);
    }
  );

  it.each([
    '',
    '/absolute',
    '../outside',
    'a/../outside',
    './page',
    'a//page',
    'a\\page',
    'a/./page',
    'a/\u0000page',
    'a/\npage',
    'a/\u007fpage',
    'e\u0301.md',
    'page/',
  ])('still rejects unsafe file path %j', (path) => {
    expect(() => assertWorkspaceArchiveFilePath(path)).toThrow();
    expect(() => workspaceArchiveHeader(path, 'file', 0)).toThrow();
  });
});
