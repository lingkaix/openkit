import { createHash, randomUUID } from 'node:crypto';
import { buffer } from 'node:stream/consumers';
import { zstdDecompressSync } from 'node:zlib';
import { extract } from 'tar-stream';
import { expect } from 'vitest';
import { type Caller, type Core, ok, type Person, type Reply } from './core-process.js';

/** The bytes of the imported file, which Core keeps in a file of their own. */
export const IMPORTED_BYTES = 'Bytes osprey';

/** One way in which a person reads one piece of accepted content back. */
export interface ContentRead {
  /** What the content is to its author. */
  readonly name: string;
  readonly operation: string;
  readonly input: Readonly<Record<string, unknown>>;
  /** Text that only this content contains. */
  readonly marker: string;
}

/** Computes the digest form that the public file and Material operations take. */
export function contentDigest(content: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}

/** Imports one text file into a Workspace through the public file entry. */
export async function importFile(
  core: Core,
  workspaceId: string,
  file: { readonly title: string; readonly bytes: string },
  caller: Caller,
  requestId: string = randomUUID()
): Promise<Reply> {
  return core.request(
    `/api/app/operations/artifact.import?${new URLSearchParams({
      workspaceId,
      title: file.title,
      mediaType: 'text/plain',
      contentDigest: contentDigest(file.bytes),
      byteLength: String(Buffer.byteLength(file.bytes)),
    })}`,
    {
      headers: {
        'content-type': 'application/octet-stream',
        'x-openkit-request-id': requestId,
      },
      body: file.bytes,
    },
    caller
  );
}

/** Downloads one stored file version as its exact bytes. */
export async function downloadFile(
  core: Core,
  file: {
    readonly workspaceId: string;
    readonly artifactId: string;
    readonly artifactVersion: number;
  },
  caller: Caller
): Promise<Reply> {
  return core.request(
    `/api/app/operations/artifact.download?${new URLSearchParams({
      workspaceId: file.workspaceId,
      artifactId: file.artifactId,
      artifactVersion: String(file.artifactVersion),
    })}`,
    { method: 'GET' },
    caller
  );
}

/** Downloads an export of a Workspace as an administrator does. Gives the text of each file by its path. */
export async function readExport(
  core: Core,
  workspaceId: string,
  exportId: string,
  caller: Caller
): Promise<ReadonlyMap<string, string>> {
  const archive = await core.send(
    `/api/app/workspaces/${workspaceId}/exports/${exportId}/archive`,
    { method: 'GET' },
    caller
  );
  expect(archive.status).toBe(200);
  const entries = extract();
  entries.end(zstdDecompressSync(await archive.arrayBuffer()));
  const files = new Map<string, string>();
  for await (const entry of entries) {
    const { name } = entry.header;
    expect(files.has(name), `${name} is in the export twice`).toBe(false);
    files.set(name, (await buffer(entry)).toString('utf8'));
  }
  return files;
}

/** Writes one complete Knowledge or Memory page with one body. */
export function page(
  title: string,
  body: string,
  owner:
    | { readonly kind: 'workspace'; readonly workspaceId: string }
    | { readonly kind: 'user'; readonly userId: string }
    | { readonly kind: 'server' },
  sources: readonly string[] = []
): string {
  const authored = '2026-12-01T00:00:00.000Z';
  return [
    '---',
    'type: "KnowledgePage"',
    `title: ${JSON.stringify(title)}`,
    'status: "stable"',
    `sources: ${JSON.stringify(sources.map((resource) => ({ resource })))}`,
    `generated: ${JSON.stringify({ by: 'human:fixture', at: authored })}`,
    'x-openkit-schema-version: "openkit-scope-knowledge-schema-v2"',
    `x-openkit-scope: ${JSON.stringify(owner)}`,
    'x-openkit-required-features: ["openkit.knowledge-owner-scope.v1","openkit.knowledge-git-notebook.v1"]',
    'x-openkit-review-state: "user-authored"',
    'x-openkit-sensitivity: "normal"',
    'x-openkit-freshness: "unknown"',
    '---',
    body,
    '',
  ].join('\n');
}

/** Creates one Light App with one record in a Workspace. */
export async function writeLightApp(
  core: Core,
  workspaceId: string,
  author: Person
): Promise<ContentRead> {
  const call = async (operation: string, input: Readonly<Record<string, unknown>>) =>
    ok(await core.call(operation, { workspaceId, ...input }, author.session));
  const app = await call('kernel.apps.create', {
    format: 'openkit.light-app',
    schemaVersion: 1,
    title: 'Contacts',
    purpose: 'Keep the launch contacts.',
    collections: [
      {
        name: 'contacts',
        type: 'base',
        description: 'Contacts.',
        fields: [{ name: 'note', type: 'text', required: true, description: 'Note.' }],
        indexes: [],
      },
    ],
  });
  await call('kernel.records.create', {
    appId: app.appId,
    collection: 'contacts',
    schemaRevision: 1,
    data: { note: 'Record merlin' },
  });
  return {
    name: 'a Light App record',
    operation: 'kernel.records.list',
    input: { workspaceId, appId: app.appId, collection: 'contacts', schemaRevision: 1 },
    marker: 'Record merlin',
  };
}

/** Creates one Knowledge source and one Knowledge page in a Workspace. */
export async function writeKnowledge(
  core: Core,
  workspaceId: string,
  author: Person
): Promise<readonly ContentRead[]> {
  const workspace = { workspaceId };
  const call = async (operation: string, input: Readonly<Record<string, unknown>>) =>
    ok(await core.call(operation, { ...workspace, ...input }, author.session));
  const reads: ContentRead[] = [];
  const read = (name: string, operation: string, input: object, marker: string) =>
    reads.push({ name, operation, input: { ...workspace, ...input }, marker });

  const source = await call('knowledge.source.register', {
    kind: 'document',
    title: 'Interview kestrel',
    content: 'The interview text.',
  });
  read(
    'a Knowledge source',
    'knowledge.source.read',
    { sourceId: source.source.id },
    'Interview kestrel'
  );

  const notebook = await call('knowledge.notebook.list', {});
  await call('knowledge.notebook.create', {
    baseRevision: notebook.notebookRevision,
    path: 'launch.md',
    summary: 'Record the launch decision',
    content: page('Launch', 'Page lapwing', { kind: 'workspace', workspaceId }),
  });
  read('a Knowledge page', 'knowledge.notebook.list', {}, 'Page lapwing');
  return reads;
}

/**
 * Creates a shared Thread, a Material, a Light App record and a file through their public operations.
 * Knowledge has its own writer, `writeKnowledge`.
 *
 * @param lightApp Whether the content includes a Light App.
 * @returns How each piece is read back, in the order of acceptance.
 */
export async function writeWorkspaceContent(
  core: Core,
  workspaceId: string,
  author: Person,
  lightApp = true
): Promise<readonly ContentRead[]> {
  const workspace = { workspaceId };
  const call = async (operation: string, input: Readonly<Record<string, unknown>>) =>
    ok(await core.call(operation, { ...workspace, ...input }, author.session));
  const reads: ContentRead[] = [];
  const read = (name: string, operation: string, input: object, marker: string) =>
    reads.push({ name, operation, input: { ...workspace, ...input }, marker });

  const thread = await call('thread.create', {
    name: 'Shared launch heron',
    visibility: 'workspace',
  });
  read('a shared Thread', 'thread.read', { threadId: thread.id }, 'Shared launch heron');

  const material = await call('material.create', {
    title: 'Launch notes',
    kind: 'markdown',
    sensitivity: 'internal',
  });
  const revision = await call('material.revision-save', {
    materialId: material.materialId,
    expectedRevisionId: null,
    content: 'Material ibis',
    contentDigest: contentDigest('Material ibis'),
  });
  read(
    'a Material revision',
    'material.revision-read',
    { materialId: material.materialId, revisionId: revision.revisionId },
    'Material ibis'
  );

  if (lightApp) reads.push(await writeLightApp(core, workspaceId, author));

  const file = ok(
    await importFile(
      core,
      workspaceId,
      { title: 'File nightjar', bytes: IMPORTED_BYTES },
      author.session
    )
  );
  read('an imported file', 'artifact.read', { artifactId: file.artifactId }, 'File nightjar');
  return reads;
}
