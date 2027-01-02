// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { CONVERSATION_FILE_MEDIA_TYPE } from '@openkit/app-api-schemas';
import { workerSessionInputPaths } from '@openkit/worker-protocol';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  resolveSystemPrlimitExecutable,
  resolveWeavonExecutable,
} from '../context/weavon-document-text.js';
import { retrievalExecutable } from '../knowledge/retrieval-service.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  removeMember,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
  workerTurn,
} from '../test-support/outside-host.js';
import { sharedWorkers } from '../test-support/worker-tools.js';
import { page } from '../test-support/workspace-content.js';

/*
 * A Worker reads, searches and sees the sources that its work brought, through the published Tools
 * `work_source_read`, `work_source_search` and `work_source_view`, and nothing else.
 */

let provider: ModelProvider;
let seed: WorkerSeed;

/** Stops before Core starts when a tool this file needs is absent. */
async function requireNamedSourceTools(): Promise<void> {
  if (!(await resolveWeavonExecutable())) throw new Error('Missing tool: weavon.');
  if (!(await resolveSystemPrlimitExecutable())) throw new Error('Missing tool: prlimit.');
  const kernel = await retrievalExecutable();
  try {
    await access(kernel, constants.X_OK);
  } catch {
    throw new Error('Missing tool: retrieval-kernel.');
  }
}

await requireNamedSourceTools();

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  const { dataRoot, administrator } = seed.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
});
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

const sha = (bytes: Uint8Array | string) =>
  `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

/** A valid PDF with exact cross references. A page `@scanned` holds only a picture, and no text. */
function pdf(pages: readonly string[], mark?: string): Buffer {
  const objects: Buffer[] = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(
      `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`
    ),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ];
  for (const page of pages) {
    const stream =
      page === '@scanned'
        ? Buffer.concat([
            Buffer.from('q 100 0 0 100 72 600 cm BI /W 1 /H 1 /CS /RGB /BPC 8 ID '),
            Buffer.from([255, 255, 255]),
            Buffer.from(' EI Q\n'),
          ])
        : Buffer.from(`BT /F1 12 Tf 72 720 Td (${page}) Tj ET\n`);
    objects.push(
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`
      ),
      Buffer.concat([
        Buffer.from(`<< /Length ${stream.length} >>\nstream\n`),
        stream,
        Buffer.from('\nendstream'),
      ])
    );
  }
  const parts = [
    Buffer.from(
      mark === undefined
        ? '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n'
        : `%PDF-1.4\n%${mark}\n%\xe2\xe3\xcf\xd3\n`,
      'latin1'
    ),
  ];
  const offsets: number[] = [];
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
  const xref = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`
    )
  );
  return Buffer.concat(parts);
}

/** A picture of one colour. */
function picture(width: number, height: number, colour: string): Buffer {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = colour;
  context.fillRect(0, 0, width, height);
  return canvas.toBuffer('image/png');
}

/** Imports one file as an Artifact of the Workspace. */
async function importArtifact(
  core: Core,
  person: Person,
  title: string,
  mediaType: string,
  bytes: Buffer
): Promise<{ artifactId: string; artifactVersion: number }> {
  const { workspaceId } = seed.team;
  const query = new URLSearchParams({
    workspaceId,
    title,
    mediaType,
    contentDigest: sha(bytes),
    byteLength: String(bytes.byteLength),
  });
  const reply = await core.request(
    `/api/app/operations/artifact.import?${query}`,
    {
      headers: { 'content-type': 'application/octet-stream', 'x-openkit-request-id': randomUUID() },
      body: new Uint8Array(bytes),
    },
    person.session
  );
  return { artifactId: ok(reply).artifactId, artifactVersion: 1 };
}

const FILES = {
  report: {
    title: 'Report',
    mediaType: 'application/pdf',
    bytes: pdf(['Alpha walnut', 'Beta oak']),
  },
  scan: { title: 'Scan', mediaType: 'application/pdf', bytes: pdf(['Front page', '@scanned']) },
  broken: {
    title: 'Broken',
    mediaType: 'application/pdf',
    bytes: Buffer.from('%PDF-1.4\ngarbage'),
  },
  row: { title: 'Row', mediaType: 'application/pdf', bytes: pdf([`${'a'.repeat(48)}!`]) },
  many: {
    title: 'Many',
    mediaType: 'application/pdf',
    bytes: pdf(Array.from({ length: 8 }, (_, index) => `Line ${index + 1} cedar`)),
  },
  photo: { title: 'Photo', mediaType: 'image/png', bytes: picture(40, 30, '#ff0000') },
  largePhoto: {
    title: 'Large Photo',
    mediaType: 'image/png',
    bytes: picture(2000, 1600, '#123456'),
  },
  notes: {
    title: 'Notes',
    mediaType: 'text/plain',
    bytes: Buffer.from(Array.from({ length: 3000 }, (_, i) => `Line ${i + 1}`).join('\n')),
  },
} as const;
type Name = keyof typeof FILES;

interface DeliveredPackage {
  readonly manifest: {
    readonly sourceFiles: readonly { readonly name: string; readonly packagePath: string }[];
    readonly knowledgeSelections: readonly {
      readonly knowledgePageId?: string;
      readonly packagePath?: string;
    }[];
    readonly materialSelections: readonly { readonly packagePath?: string }[];
  };
  readonly originalPaths: readonly string[];
}

/** Reads the package manifest and delivered original paths from what the Host actually received. */
function deliveredPackage({ lineage, place }: WorkerTurn): DeliveredPackage {
  const root = `context/${workerSessionInputPaths(lineage.launchId).contextRelativePath}/`;
  const files = new Map<string, Buffer>();
  for (const [path, bytes] of place.files) {
    if (path.startsWith(root)) files.set(path.slice(root.length), bytes);
  }
  const manifestText = files.get('package.json')?.toString('utf8');
  if (!manifestText) throw new Error('The delivered Worker package did not include package.json.');
  const manifest = JSON.parse(manifestText) as DeliveredPackage['manifest'];
  const originalPaths = [...files.keys()].filter((path) => path.startsWith('originals/'));
  return { manifest, originalPaths };
}

type SharedDeployment = {
  readonly opened: () => Awaited<ReturnType<typeof openWorkers>>;
  readonly endWithCase: (task: WorkerTask, owner: Person) => void;
};

/** A Worker that runs a new Task about these files, and the delivered paths it received. */
async function workerWith(
  names: readonly Name[],
  options: {
    readonly person?: Person;
    readonly shared?: SharedDeployment;
    readonly prepare?: (thread: { call: Call; threadId: string }) => Promise<void>;
  } = {}
) {
  const { workspaceId } = seed.team;
  const person = options.person ?? seed.team.owner;
  const { core, host } = options.shared ? options.shared.opened() : await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const call: Call = async (operation, input, by = person) =>
    ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));
  const { id: threadId } = await call('thread.create', { name: 'Work', visibility: 'workspace' });
  await options.prepare?.({ call, threadId });
  const artifactRefs: { artifactId: string; artifactVersion: number }[] = [];
  for (const name of names) {
    const { title, mediaType, bytes } = FILES[name];
    artifactRefs.push(await importArtifact(core, person, title, mediaType, bytes));
  }
  const { turn } =
    artifactRefs.length > 0
      ? await call('conversation.submit', {
          threadId,
          targetRef: 'new-task-worker',
          input: 'Look at these.',
          artifactRefs,
        })
      : await call('task.start', { threadId, input: 'Do the plan.' });
  const task: WorkerTask = { workspaceId, threadId: turn.threadId, turnId: turn.id };
  options.shared?.endWithCase(task, seed.team.owner);
  const worker = await workerTurn(host, task);
  const delivered = deliveredPackage(worker);
  const paths = Object.fromEntries(
    names.map((name) => {
      const entry = delivered.manifest.sourceFiles.find(
        (source) => source.name === FILES[name].title
      );
      if (!entry) throw new Error(`Missing delivered source path for ${name}.`);
      return [name, entry.packagePath];
    })
  ) as Record<Name, string>;
  return { core, host, worker, paths, delivered, call, threadId };
}

/** A Worker that runs a new Task whose message came with these files, and the delivered paths it got. */
async function workerWithFiles(names: readonly Name[], shared?: SharedDeployment) {
  const { workspaceId, owner } = seed.team;
  const { core, host } = shared ? shared.opened() : await openWorkers(seed);
  host.worker = (turn) => turn.start();
  const call: Call = async (operation, input, by = owner) =>
    ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));
  const { id: threadId } = await call('thread.create', { name: 'Talk', visibility: 'workspace' });
  const requestId = randomUUID();
  const files = names.map((name) => FILES[name]);
  const message = Buffer.from(
    JSON.stringify({
      ...{ workspaceId, threadId, targetRef: 'new-task-worker', input: 'Look at these.' },
      ...{ fileHandoffConfirmed: true, requestId },
      fileInputs: files.map(({ title, mediaType, bytes }) => ({
        ...{ name: title, mediaType, sizeBytes: bytes.byteLength, contentDigest: sha(bytes) },
      })),
    })
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(message.byteLength);
  const reply = await core.request(
    '/api/app/operations/conversation.submit',
    {
      headers: {
        'content-type': CONVERSATION_FILE_MEDIA_TYPE,
        'x-openkit-request-id': requestId,
      },
      body: Buffer.concat([length, message, ...files.map(({ bytes }) => bytes)]),
    },
    owner.session
  );
  const { turn } = ok(reply);
  const task: WorkerTask = { workspaceId, threadId: turn.threadId, turnId: turn.id };
  shared?.endWithCase(task, owner);
  const worker = await workerTurn(host, task);
  const { manifest } = deliveredPackage(worker);
  const paths = Object.fromEntries(
    names.map((name) => {
      const entry = manifest.sourceFiles.find((source) => source.name === FILES[name].title);
      if (!entry) throw new Error(`Missing delivered file source path for ${name}.`);
      return [name, entry.packagePath];
    })
  ) as Record<Name, string>;
  return { core, worker, paths, threadId: turn.threadId as string };
}

// biome-ignore lint/suspicious/noExplicitAny: each case reads the fields of its own reply.
type Call = (operation: string, input: object, by?: Person) => Promise<any>;

/** A person attaches a Material with one text to the Thread, for the next Worker. */
async function attach({ call, threadId }: { call: Call; threadId: string }, content: string) {
  const { materialId } = await call('material.create', {
    title: 'Plan',
    kind: 'markdown',
    sensitivity: 'internal',
  });
  await call('material.revision-save', {
    materialId,
    expectedRevisionId: null,
    content,
    contentDigest: sha(content),
  });
  await call('material.bind', { threadId, materialId, expectedBindingState: 'not_bound' });
}

/** What one call of a Tool gives the agent: its MCP result. */
async function use(worker: WorkerTurn, name: string, input: Record<string, unknown>) {
  const reply = await worker.tool('openkit-work', name, input);
  accepted(reply);
  const line = reply.text.split('\n').find((one) => one.startsWith('data:'));
  return JSON.parse(line?.slice('data:'.length) ?? reply.text).result as {
    isError?: boolean;
    content: { type: string; text?: string; data?: string; mimeType?: string }[];
    structuredContent: Record<string, unknown> & { code?: string };
  };
}
const facts = async (worker: WorkerTurn, name: string, input: Record<string, unknown>) =>
  (await use(worker, name, input)).structuredContent;

/** Distinguishes an access/source denial from an unrelated transport or 500 failure. */
function expectAccessDenied(reply: { readonly status: number; readonly text: string }) {
  if (reply.status === 200) {
    const line = reply.text.split('\n').find((one) => one.startsWith('data:'));
    const parsed = JSON.parse(line?.slice('data:'.length) ?? reply.text).result as {
      isError?: boolean;
      structuredContent?: { code?: string };
    };
    expect(parsed.isError).toBe(true);
    expect(['source_unavailable', 'forbidden', 'turn_not_active']).toContain(
      parsed.structuredContent?.code
    );
  } else {
    expect([401, 403, 404, 409]).toContain(reply.status);
  }
}

describe('while Core runs', () => {
  const shared = sharedWorkers(() => seed);

  describe('the Tools for sources', () => {
    it('are offered to a Worker whose package has a source', async () => {
      const { worker } = await workerWith(['report'], { shared });
      const reply = await worker.tools('openkit-work');
      const { tools } = JSON.parse(reply.text).result;
      expect(tools.map(({ name }: { name: string }) => name)).toEqual(
        expect.arrayContaining(['work_source_read', 'work_source_search', 'work_source_view'])
      );
    });

    it('reach only a source in the index of the package of the Worker', async () => {
      const { worker, delivered } = await workerWith(['report'], { shared });
      expect(delivered.originalPaths.length).toBeGreaterThan(0);
      for (const path of [
        'instructions.md',
        delivered.originalPaths[0]!,
        '/etc/passwd',
        'package.json',
      ])
        expect(await facts(worker, 'work_source_read', { path })).toMatchObject({
          code: 'source_not_selected',
        });
    });
  });

  describe('the files that a person sent with the message', () => {
    it('are read, searched and seen like every other source', async () => {
      const { worker, paths } = await workerWithFiles(['notes', 'report', 'photo'], shared);
      expect((await facts(worker, 'work_source_read', { path: paths.notes })).text).toMatch(
        /^Line 1\n/
      );
      const read = await facts(worker, 'work_source_read', { path: paths.report, mode: 'read' });
      expect(read).toMatchObject({ eof: true, coverage: { complete: true, totalPages: 2 } });
      expect(read.text).toContain('Beta oak');
      expect(
        await facts(worker, 'work_source_search', { path: paths.report, query: 'oak' })
      ).toMatchObject({ hits: [{ page: 2 }], original: { digest: sha(FILES.report.bytes) } });
      const seen = await use(worker, 'work_source_view', { path: paths.photo });
      expect(seen.content.map(({ type }) => type)).toEqual(['text', 'image']);
      expect(JSON.parse(seen.content[0]?.text ?? '')).toMatchObject({
        original: { digest: sha(FILES.photo.bytes), width: 40, height: 30 },
      });
    });

    it('stay readable for the Worker when the rules of the Thread close it to the Agent', async () => {
      const { owner, workspaceId } = seed.team;
      const { core, worker, paths, threadId } = await workerWithFiles(['report'], shared);
      await restrictThread(core, workspaceId, owner, {
        ...{ target: threadId, readers: [owner] },
        actions: [
          ...['thread.read', 'turn.run', 'runtime.launch', 'workspace.read'],
          ...['workspace.write', 'llm.gateway.use'],
        ],
        agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
      });
      const read = await facts(worker, 'work_source_read', { path: paths.report, mode: 'read' });
      expect(read.text).toContain('Alpha walnut');
    });
  });

  describe('work_source_read', () => {
    it('reads the text of a PDF, and says that it read all of it', async () => {
      const { worker, paths } = await workerWith(['report'], { shared });
      const read = await facts(worker, 'work_source_read', { path: paths.report, mode: 'read' });
      expect(read).toMatchObject({
        status: 'ready',
        eof: true,
        coverage: { kind: 'pdf-text-layer', complete: true, totalPages: 2 },
        sourceByteLength: FILES.report.bytes.byteLength,
      });
      expect(read.text).toContain('Alpha walnut');
      expect(read.text).toContain('Beta oak');
    });

    it('says so when it could read only part of a PDF', async () => {
      const { worker, paths } = await workerWith(['scan'], { shared });
      const read = await facts(worker, 'work_source_read', { path: paths.scan, mode: 'read' });
      expect(read).toMatchObject({
        coverage: { complete: false, pagesWithoutText: [2], provesCompleteBodyAbsence: false },
      });
      expect(read.note).toMatch(/could not read/i);
      expect(read.note).not.toMatch(/not found/i);
      expect(read.text).toContain('Front page');
    });

    it('reads a long text in bounded pages that go on where the last one ended', async () => {
      const { worker, paths } = await workerWith(['notes'], { shared });
      const first = await facts(worker, 'work_source_read', { path: paths.notes });
      expect(first).toMatchObject({ mode: 'preview', eof: false, lineCount: 50 });
      let text = '';
      let cursor = (first as { cursor: unknown }).cursor;
      let eof = false;
      for (let pageIndex = 0; cursor && pageIndex < 10; pageIndex++) {
        const next = await facts(worker, 'work_source_read', {
          path: paths.notes,
          mode: 'read',
          cursor,
        });
        text += next.text;
        cursor = next.cursor;
        eof = Boolean(next.eof);
      }
      expect(eof).toBe(true);
      expect(cursor).toBeFalsy();
      expect(first.text + text).toBe(FILES.notes.bytes.toString('utf8'));
    });

    it('ends one call with a reason for a file that breaks the parser, and the next call works', async () => {
      const { worker, paths } = await workerWith(['broken', 'report'], { shared });
      const result = await use(worker, 'work_source_read', { path: paths.broken, mode: 'read' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ code: 'source_unavailable' });
      expect(result.structuredContent.message).toMatch(/invalid-pdf|resource-limited/);
      const next = await facts(worker, 'work_source_read', { path: paths.report, mode: 'read' });
      expect(next.text).toContain('Alpha walnut');
    });

    it('reads every page of a PDF that would not fit if every page were held at once', async () => {
      const { worker, paths } = await workerWith(['many'], { shared });
      const read = await facts(worker, 'work_source_read', { path: paths.many, mode: 'read' });
      expect(read).toMatchObject({
        status: 'ready',
        eof: true,
        coverage: { complete: true, totalPages: 8 },
      });
      expect(read.text).toContain('Line 8 cedar');
    });

    it('gives nothing after the person of the work loses the Thread between two answers', async () => {
      const { owner, member, workspaceId } = seed.team;
      const { core, worker, paths, threadId } = await workerWith(['report', 'photo'], {
        person: member,
      });
      expect((await facts(worker, 'work_source_read', { path: paths.report })).text).toContain(
        'Alpha walnut'
      );
      expect(
        await facts(worker, 'work_source_search', { path: paths.report, query: 'oak' })
      ).toMatchObject({ hits: [{ page: 2 }] });
      const seen = await use(worker, 'work_source_view', { path: paths.photo });
      expect(seen.content.some((part) => part.mimeType === 'image/jpeg')).toBe(true);
      const actions = [
        'turn.run',
        'runtime.launch',
        'workspace.read',
        'workspace.write',
        'llm.gateway.use',
      ];
      await restrictThread(core, workspaceId, owner, {
        target: threadId,
        readers: [member],
        actions,
        agent: { agentId: WORKER_AGENT, actions: ['thread.read', ...actions] },
      });
      for (const [name, input] of [
        ['work_source_read', { path: paths.report }],
        ['work_source_search', { path: paths.report, query: 'oak' }],
        ['work_source_view', { path: paths.photo }],
      ] as const) {
        const reply = await worker.tool('openkit-work', name, input);
        expectAccessDenied(reply);
        expect(reply.text).not.toContain('Alpha walnut');
        expect(reply.text).not.toContain('Beta oak');
        expect(reply.text).not.toContain('image/jpeg');
      }
    });

    it('gives nothing of the Material of a Thread that its rules closed to the Agent meanwhile', async () => {
      const { owner, workspaceId } = seed.team;
      const { core, worker, delivered, threadId } = await workerWith([], {
        person: owner,
        shared,
        prepare: async (thread) => {
          await attach(thread, 'The combination is QUARTZ-VAULT-4711.');
        },
      });
      const path = delivered.manifest.materialSelections[0]?.packagePath as string;
      expect(typeof path).toBe('string');
      expect((await facts(worker, 'work_source_read', { path })).text).toContain(
        'QUARTZ-VAULT-4711'
      );
      await restrictThread(core, workspaceId, owner, {
        ...{ target: threadId, readers: [owner] },
        actions: [
          ...['thread.read', 'turn.run', 'runtime.launch', 'workspace.read'],
          ...['workspace.write', 'llm.gateway.use'],
        ],
        agent: { agentId: WORKER_AGENT, actions: ['workspace.write'] },
      });
      const reply = await worker.tool('openkit-work', 'work_source_read', { path });
      expectAccessDenied(reply);
      expect(reply.text).not.toContain('QUARTZ-VAULT-4711');
    });
  });

  describe('work_source_search', () => {
    it('finds words in the text of a PDF with the page that they are on', async () => {
      const { worker, paths } = await workerWith(['report'], { shared });
      const found = await facts(worker, 'work_source_search', { path: paths.report, query: 'oak' });
      expect(found).toMatchObject({
        coverage: { complete: true },
        hits: [{ page: 2, text: expect.stringContaining('Beta oak') }],
        more: false,
        original: { digest: sha(FILES.report.bytes) },
      });
      const pattern = { path: paths.report, mode: 'regex', query: '^Al.+nut$' };
      expect(await facts(worker, 'work_source_search', pattern)).toMatchObject({
        hits: [{ page: 1 }],
      });
      const either = await facts(worker, 'work_source_search', {
        path: paths.report,
        query: 'walnut Beta',
      });
      expect(
        Array.isArray(either.hits) &&
          either.hits.some((hit: { page?: number }) => hit.page === 1 || hit.page === 2)
      ).toBe(true);
      expect(
        await facts(worker, 'work_source_search', { path: paths.report, query: '   ' })
      ).toMatchObject({ hits: [], more: false });
      const invalid = await facts(worker, 'work_source_search', {
        path: paths.report,
        mode: 'regex',
        query: 'a*',
      });
      expect(invalid).toMatchObject({ code: 'invalid_request' });
      expect(typeof invalid.message).toBe('string');
      expect((invalid.message as string).length).toBeGreaterThan(0);
    });

    it('does not answer "not found" for pages that it could not read', async () => {
      const { worker, paths } = await workerWith(['scan'], { shared });
      const found = await facts(worker, 'work_source_search', {
        path: paths.scan,
        query: 'invoice',
      });
      expect(found).toMatchObject({
        hits: [],
        coverage: { complete: false, pagesWithoutText: [2] },
      });
      expect(found.note).toMatch(/proves nothing|could not read/i);
      expect(found.note).not.toMatch(/not found/i);
    });

    it('searches distinct PDFs with the same text at the same time', async () => {
      const { workspaceId, owner } = seed.team;
      const { core, host } = shared.opened();
      host.worker = (turn) => turn.start();
      const call: Call = async (operation, input, by = owner) =>
        ok(await core.call(operation, { workspaceId, ...input }, by.session, randomUUID()));
      const { id: threadId } = await call('thread.create', {
        name: 'Copies',
        visibility: 'workspace',
      });
      const copies = Array.from({ length: 4 }, (_, index) => ({
        title: `Same text ${index + 1}`,
        bytes: pdf(['Alpha walnut', 'Beta oak'], `copy ${index + 1}`),
      }));
      const artifactRefs: { artifactId: string; artifactVersion: number }[] = [];
      for (const copy of copies) {
        artifactRefs.push(
          await importArtifact(core, owner, copy.title, 'application/pdf', copy.bytes)
        );
      }
      const { turn } = await call('conversation.submit', {
        threadId,
        targetRef: 'new-task-worker',
        input: 'Look at these.',
        artifactRefs,
      });
      const task: WorkerTask = { workspaceId, threadId: turn.threadId, turnId: turn.id };
      shared.endWithCase(task, owner);
      const worker = await workerTurn(host, task);
      const { manifest } = deliveredPackage(worker);
      const deliveredPaths = copies.map((copy) => {
        const entry = manifest.sourceFiles.find((source) => source.name === copy.title);
        if (!entry) throw new Error(`Missing delivered path for ${copy.title}.`);
        return entry.packagePath;
      });
      const textRoot = join(
        core.dataRoot,
        'workspaces',
        workspaceId,
        'indexes',
        'work-source-text'
      );
      const readIndexEntries = async () =>
        readdir(textRoot)
          .then((entries) => entries.sort())
          .catch(() => [] as string[]);
      const entriesBefore = await readIndexEntries();
      const found = await Promise.all(
        deliveredPaths.map((path) => facts(worker, 'work_source_search', { path, query: 'walnut' }))
      );
      const digests = found.map(representationDigest);
      expect(new Set(digests).size).toBe(1);
      for (const [index, one] of found.entries()) {
        expect(one).toMatchObject({
          hits: [{ page: 1, text: expect.stringContaining('Alpha walnut') }],
          original: { digest: sha(copies[index]!.bytes) },
        });
      }
      expect(await readIndexEntries()).toEqual(entriesBefore);
    });
  });

  describe('a search pattern that is made to be slow', () => {
    it('ends its own call with a reason, and Core and the next call go on', async () => {
      const { core, worker, paths } = await workerWith(['row'], { shared });
      const done = await facts(worker, 'work_source_search', {
        ...{ path: paths.row, mode: 'regex', query: '^(a+)+$' },
      });
      if (done.code === 'source_unavailable') {
        expect(done.message).toContain('search took too long');
      } else {
        expect(done).toMatchObject({ hits: [], coverage: { complete: true } });
      }
      expect((await core.request('/api/health', { method: 'GET' })).status).toBe(200);
      expect(
        await facts(worker, 'work_source_search', { path: paths.row, mode: 'exact', query: 'aaa!' })
      ).toMatchObject({ hits: [{ page: 1 }] });
    });
  });

  describe('work_source_view', () => {
    it('shows a picture as a bounded JPEG, with what it shows', async () => {
      const { worker, paths } = await workerWith(['largePhoto'], { shared });
      const result = await use(worker, 'work_source_view', { path: paths.largePhoto });
      expect(result.isError).toBeFalsy();
      const image = result.content.find(({ type }) => type === 'image');
      expect(image?.mimeType).toBe('image/jpeg');
      const bytes = Buffer.from(image?.data ?? '', 'base64');
      expect(bytes.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
      expect(bytes.byteLength).toBeLessThanOrEqual(262_144);
      // A client that prefers structured content would give its agent the facts without the picture.
      expect(result.structuredContent).toBeUndefined();
      const meta = JSON.parse(result.content[0]?.text ?? '') as {
        original: { digest: string; width: number; height: number };
        page: number | null;
        delivered: {
          digest: string;
          byteLength: number;
          mediaType: string;
          width: number;
          height: number;
        };
      };
      expect(meta).toMatchObject({
        original: { digest: sha(FILES.largePhoto.bytes), width: 2000, height: 1600 },
        page: null,
        delivered: { digest: sha(bytes), byteLength: bytes.byteLength, mediaType: 'image/jpeg' },
      });
      expect(meta.delivered.width).toBeLessThanOrEqual(1536);
      expect(meta.delivered.height).toBeLessThanOrEqual(1536);
      expect(meta.delivered.width).toBeLessThan(2000);
    });

    it('shows one page of a PDF, and only a page that is named', async () => {
      const { worker, paths } = await workerWith(['report'], { shared });
      const page1 = await use(worker, 'work_source_view', { path: paths.report, page: 1 });
      const page2 = await use(worker, 'work_source_view', { path: paths.report, page: 2 });
      expect(page2.content.map(({ type }) => type)).toEqual(['text', 'image']);
      expect(JSON.parse(page2.content[0]?.text ?? '')).toMatchObject({
        page: 2,
        coordinateSpace: 'pdf-page-raster-72dpi',
      });
      const bytes1 = Buffer.from(
        page1.content.find(({ type }) => type === 'image')?.data ?? '',
        'base64'
      );
      const bytes2 = Buffer.from(
        page2.content.find(({ type }) => type === 'image')?.data ?? '',
        'base64'
      );
      expect(bytes2.equals(bytes1)).toBe(false);
      expect(await facts(worker, 'work_source_view', { path: paths.report })).toMatchObject({
        code: 'invalid_request',
      });
    });
  });
});

describe('work_source_read with its own deployment', () => {
  it('does not call a blocked staging directory a space shortage', async () => {
    const { core, worker, paths } = await workerWith(['report']);
    const staging = join(core.dataRoot, 'workspaces', '.staging');
    await rm(staging, { recursive: true, force: true });
    try {
      await writeFile(staging, 'not a directory');
      const result = await use(worker, 'work_source_read', { path: paths.report, mode: 'read' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ code: 'source_unavailable' });
      expect(result.structuredContent.message).toMatch(/temporary storage/i);
      expect(result.structuredContent.message).not.toMatch(/space|quota|disk full/i);
    } finally {
      await rm(staging, { force: true });
      await mkdir(staging, { recursive: true });
    }
  });

  it('gives nothing of a source that the person of the work cannot read any more', async () => {
    const { owner, member, workspaceId } = seed.team;
    const { core, worker, paths } = await workerWith(['report'], { person: member });
    expect((await facts(worker, 'work_source_read', { path: paths.report })).text).toContain(
      'Alpha'
    );
    await removeMember(core, workspaceId, owner, member);
    const reply = await worker.tool('openkit-work', 'work_source_read', { path: paths.report });
    expectAccessDenied(reply);
    expect(reply.text).not.toContain('Alpha');
  });

  it('reads the selected notebook commit after the page is edited', async () => {
    const { owner, workspaceId } = seed.team;
    const { core, host } = await openWorkers(seed);
    host.worker = (turn) => turn.start();
    const call = async (operation: string, input: object) =>
      ok(await core.call(operation, { workspaceId, ...input }, owner.session, randomUUID()));
    const { notebookRevision } = await call('knowledge.notebook.list', {});
    await call('knowledge.notebook.create', {
      baseRevision: notebookRevision,
      path: 'door.md',
      summary: 'Write Door',
      content: page('Door', 'The door of the pavilion is painted with walnut oil.', {
        kind: 'workspace',
        workspaceId,
      }),
    });
    const { id: threadId } = await call('thread.create', {
      name: 'Door work',
      visibility: 'workspace',
    });
    const { turn } = await call('conversation.submit', {
      threadId,
      targetRef: 'new-task-worker',
      input: 'Which oil is for the door of the pavilion?',
    });
    const worker = await workerTurn(host, {
      workspaceId,
      threadId: turn.threadId,
      turnId: turn.id,
    });
    const selected = deliveredPackage(worker).manifest.knowledgeSelections.find(
      (entry) => entry.knowledgePageId === 'door'
    );
    if (typeof selected?.packagePath !== 'string') throw new Error('The page was not selected.');
    const path = selected.packagePath;
    expect((await facts(worker, 'work_source_read', { path })).text).toContain('walnut oil');
    const head = await call('knowledge.notebook.list', {});
    await call('knowledge.notebook.update', {
      baseRevision: head.notebookRevision,
      summary: 'Change the oil',
      changes: [
        {
          path: 'door.md',
          content: page('Door', 'The door of the pavilion is painted with linseed oil.', {
            kind: 'workspace',
            workspaceId,
          }),
        },
      ],
    });
    const again = await facts(worker, 'work_source_read', { path });
    expect(again.text).toContain('walnut oil');
    expect(again.text).not.toContain('linseed');
  });
});

function representationDigest(value: Record<string, unknown>): string {
  const representation = value.representation;
  if (typeof representation !== 'object' || representation === null) {
    throw new Error('The search gave no representation.');
  }
  const digest = Reflect.get(representation, 'digest');
  if (typeof digest !== 'string') throw new Error('The search gave no representation digest.');
  return digest;
}
