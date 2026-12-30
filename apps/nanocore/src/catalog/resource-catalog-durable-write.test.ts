// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EMPTY_RESOURCE_CATALOG, type ResourceCatalogDocument } from '@openkit/config-schema';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { readConfigHeadIdInTx } from '../config/config-spine-sql.js';
import { shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { workspaceGenerationPath } from '../storage/fs-layout.js';
import { withReadOnlyTxInWorker, withStagedDatabaseWrite } from '../storage/migrate.js';
import { createLocalWorkspaceFixture } from '../test-support/workspace-fixture.js';
import { projectCatalogExportInTx } from './catalog-portability.js';
import {
  catalogDocumentPath,
  createMcpConfig,
  importWorkspaceSkill,
  updateMcpBinding,
} from './resource-catalog.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  readSupplyCatalogHeadStateInTx,
  supplyCatalogConfigKey,
} from './supply-catalog-sql.js';

const durability = vi.hoisted(() => ({
  paths: new Map<number, string>(),
  events: [] as Array<{
    op: 'sync' | 'rename';
    path: string;
    from?: string;
    directory?: boolean;
    mode?: number;
  }>,
  fail: undefined as ((path: string, directory: boolean) => boolean) | undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      const descriptor = actual.openSync(...args);
      durability.paths.set(descriptor, String(args[0]));
      return descriptor;
    }) as typeof actual.openSync,
    closeSync: ((descriptor: number) => {
      durability.paths.delete(descriptor);
      return actual.closeSync(descriptor);
    }) as typeof actual.closeSync,
    fsyncSync: ((descriptor: number) => {
      const path = durability.paths.get(descriptor) ?? '<untracked>';
      const directory = actual.fstatSync(descriptor).isDirectory();
      durability.events.push({
        op: 'sync',
        path,
        directory,
        mode: actual.fstatSync(descriptor).mode & 0o777,
      });
      if (durability.fail?.(path, directory)) throw new Error('Injected publication sync failure');
      return actual.fsyncSync(descriptor);
    }) as typeof actual.fsyncSync,
    renameSync: ((
      from: Parameters<typeof actual.renameSync>[0],
      to: Parameters<typeof actual.renameSync>[1]
    ) => {
      durability.events.push({ op: 'rename', from: String(from), path: String(to) });
      return actual.renameSync(from, to);
    }) as typeof actual.renameSync,
  };
});

let template: { dataRoot: string; workspaceId: string; userId: `usr_${string}` };

beforeAll(async () => {
  const created = await createLocalWorkspaceFixture();
  await shutdownCoreStorageClient(created.dataRoot);
  template = {
    dataRoot: created.dataRoot,
    workspaceId: created.workspaceId,
    userId: created.memberIds[0]! as `usr_${string}`,
  };
});

afterAll(() => {
  if (template) rmSync(template.dataRoot, { recursive: true, force: true });
});

const roots: string[] = [];
afterEach(() => {
  durability.fail = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function wsDbPath(dataRoot: string, workspaceId: string): string {
  return workspaceGenerationPath(join(dataRoot, 'workspaces', workspaceId), workspaceId, 1);
}

function readWorkspaceCatalog(dataRoot: string, workspaceId: string): ResourceCatalogDocument {
  return withReadOnlyTxInWorker(wsDbPath(dataRoot, workspaceId), (tx) =>
    readSupplyCatalogDocumentInTx(tx, { kind: 'workspace', workspaceId })
  );
}

function readWorkspaceHeadId(dataRoot: string, workspaceId: string): string | null {
  return withReadOnlyTxInWorker(wsDbPath(dataRoot, workspaceId), (tx) =>
    readConfigHeadIdInTx(tx, supplyCatalogConfigKey({ kind: 'workspace', workspaceId }))
  );
}

function publishWorkspaceCatalog(
  dataRoot: string,
  workspaceId: string,
  document: ResourceCatalogDocument
): ResourceCatalogDocument {
  const owner = { kind: 'workspace' as const, workspaceId };
  return withStagedDatabaseWrite(wsDbPath(dataRoot, workspaceId), 'workspace', (tx) => {
    const current = readSupplyCatalogHeadStateInTx(tx, owner);
    return publishSupplyCatalogDocumentInTx(tx, {
      owner,
      document,
      proposer: { kind: 'user', id: template.userId },
      reason: 'test durable catalog publication',
      decisionId: `dec_${randomUUID()}`,
      auditEventId: `aud_${randomUUID()}`,
      publishedAt: '2026-09-08T00:00:00.000Z',
      expectedReadSet: {
        expectedRevision: current.revisionId,
        targetGeneration: 'gen-durable-test',
        dependencies: [],
      },
      resolvedDependencies: [],
      targetGeneration: 'gen-durable-test',
      requestKey: `req_${randomUUID()}`,
      inputHash: `sha256:${'0'.repeat(64)}`,
      retainedSkillDigests: document.skills.versions
        .filter((v) => v.contentState !== 'purged')
        .map((v) => ({ entryId: v.entryId, digest: v.digest })),
    }).catalog;
  });
}

/** Prepares the import of a Skill with nested executable bytes. */
function snapshotFixture(withCatalogAuthority = false) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-catalog-tree-durable-'));
  cpSync(template.dataRoot, dataRoot, { recursive: true });
  roots.push(dataRoot);
  const workspaceId = template.workspaceId;
  const tree = [
    {
      kind: 'file' as const,
      path: 'SKILL.md',
      contentBase64: Buffer.from(
        '---\nname: durable\ndescription: Exercise durable snapshot publication.\n---\n# Durable Skill\n'
      ).toString('base64'),
    },
    { kind: 'directory' as const, path: 'scripts' },
    {
      kind: 'file' as const,
      path: 'scripts/run.sh',
      contentBase64: Buffer.from('#!/bin/sh\nprintf retained\n').toString('base64'),
      executable: true,
    },
  ];
  if (withCatalogAuthority) {
    publishWorkspaceCatalog(dataRoot, workspaceId, {
      ...EMPTY_RESOURCE_CATALOG,
      scope: 'workspace',
      revision: 1,
    });
  }
  const input = {
    activate: true,
    createdAt: '2026-09-08T00:00:00.000Z',
    dataRoot,
    displayName: 'Durable Skill',
    expectedRevision: withCatalogAuthority ? 1 : 0,
    producer: { id: template.userId, kind: 'user' as const },
    tree,
    workspaceId,
  };
  durability.events.length = 0;
  return {
    dataRoot,
    workspaceId,
    publish: () => {
      const imported = importWorkspaceSkill({
        ...input,
        baseCatalog: readWorkspaceCatalog(dataRoot, workspaceId),
      });
      const eventsBeforeAuthority = durability.events.length;
      const catalog = publishWorkspaceCatalog(dataRoot, workspaceId, imported.catalog);
      return { ...imported, catalog, eventsBeforeAuthority };
    },
    read: () =>
      withReadOnlyTxInWorker(wsDbPath(dataRoot, workspaceId), (tx) =>
        projectCatalogExportInTx(tx, join(dataRoot, 'workspaces', workspaceId, 'catalog'), {
          kind: 'workspace',
          workspaceId,
        })
      ),
  };
}

describe('resource catalog durable publication', () => {
  it('acknowledges MCP data before catalog publication and preserves its key and bytes on binding updates', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-catalog-mcp-directory-'));
    cpSync(template.dataRoot, dataRoot, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), 'openkit-catalog-mcp-outside-'));
    roots.push(dataRoot, outside);
    const workspaceId = template.workspaceId;
    const owner = { kind: 'workspace' as const, workspaceId };
    durability.events.length = 0;
    const previousUmask = process.umask(0o027);
    let created: ReturnType<typeof createMcpConfig>;
    try {
      created = createMcpConfig({
        baseCatalog: readWorkspaceCatalog(dataRoot, workspaceId),
        dataRoot,
        owner,
        id: 'echo',
        displayName: 'Echo',
        createdAt: '2026-09-08T00:00:00.000Z',
        expectedRevision: 0,
        allowedTools: ['echo'],
        selectCurrent: true,
        declaration: { kind: 'http', endpoint: 'https://mcp.example.test/mcp' },
      });
    } finally {
      process.umask(previousUmask);
    }
    const binding = created.catalog.mcp.bindings[0]!;
    const directory = join(
      dirname(catalogDocumentPath(dataRoot, workspaceId)),
      'mcp-data',
      binding.packageDataKey
    );
    const metadata = statSync(directory);
    expect(metadata.isDirectory()).toBe(true);
    expect(metadata.mode & 0o777).toBe(0o750);
    // Fault Tolerance, Acknowledge only what is durable: the binding cannot precede its data entry.
    expect(readWorkspaceHeadId(dataRoot, workspaceId)).toBeNull();
    expect(
      durability.events.some(
        (event) => event.op === 'sync' && event.directory && event.path === dirname(directory)
      )
    ).toBe(true);

    created = {
      ...created,
      catalog: publishWorkspaceCatalog(dataRoot, workspaceId, created.catalog),
    };
    let current = created.catalog;
    writeFileSync(join(directory, 'retained'), 'MCP process bytes');
    const update = () => {
      const next = updateMcpBinding({
        baseCatalog: readWorkspaceCatalog(dataRoot, workspaceId),
        dataRoot,
        owner,
        entryId: 'echo',
        expectedRevision: current.revision,
        binding: current.mcp.bindings[0]!,
      });
      return publishWorkspaceCatalog(dataRoot, workspaceId, next);
    };
    current = update();
    expect(current.revision).toBe(created.catalog.revision + 1);
    expect(current.mcp.bindings[0]!.packageDataKey).toBe(binding.packageDataKey);
    expect(statSync(directory).ino).toBe(metadata.ino);
    expect(statSync(directory).mode).toBe(metadata.mode);
    expect(readFileSync(join(directory, 'retained'), 'utf8')).toBe('MCP process bytes');

    const headBefore = readWorkspaceHeadId(dataRoot, workspaceId);
    durability.events.length = 0;
    durability.fail = (path, directoryEntry) => directoryEntry && path === dirname(directory);
    expect(update).toThrow('Injected publication sync failure');
    durability.fail = undefined;
    expect(readWorkspaceCatalog(dataRoot, workspaceId).revision).toBe(current.revision);
    expect(readWorkspaceHeadId(dataRoot, workspaceId)).toBe(headBefore);

    // Core Storage path safety: an existing data key cannot redirect the binding to other bytes.
    rmSync(directory, { recursive: true });
    writeFileSync(join(outside, 'retained'), 'Outside bytes');
    symlinkSync(outside, directory, 'dir');
    expect(update).toThrow();
    expect(lstatSync(directory).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual(['retained']);
    expect(readFileSync(join(outside, 'retained'), 'utf8')).toBe('Outside bytes');
    expect(readWorkspaceHeadId(dataRoot, workspaceId)).toBe(headBefore);
  });

  it('syncs the complete snapshot before publication and preserves executable bytes on readback', () => {
    const f = snapshotFixture();
    f.publish();
    const renameAt = durability.events.findIndex(
      (event) => event.op === 'rename' && event.from?.endsWith('.staging')
    );
    expect(renameAt).toBeGreaterThan(0);
    const publication = durability.events[renameAt]!;
    const staged = publication.from as string;
    const before = durability.events.slice(0, renameAt);
    const fileAt = before.findLastIndex(
      (event) =>
        event.op === 'sync' && !event.directory && event.path === join(staged, 'scripts', 'run.sh')
    );
    const directoryAt = before.findLastIndex(
      (event) => event.op === 'sync' && event.directory && event.path === join(staged, 'scripts')
    );
    const rootAt = before.findLastIndex(
      (event) => event.op === 'sync' && event.directory && event.path === staged
    );
    expect(
      before.some(
        (event) =>
          event.op === 'sync' && !event.directory && event.path === join(staged, 'SKILL.md')
      )
    ).toBe(true);
    expect(fileAt).toBeGreaterThanOrEqual(0);
    expect(directoryAt).toBeGreaterThan(fileAt);
    expect(rootAt).toBeGreaterThan(directoryAt);
    expect(
      durability.events
        .slice(renameAt + 1)
        .some(
          (event) =>
            event.op === 'sync' && event.directory && event.path === dirname(publication.path)
        )
    ).toBe(true);
    // A fresh entry directory must itself be reachable after a host crash.
    expect(
      durability.events.some(
        (event) =>
          event.op === 'sync' &&
          event.directory &&
          event.path === dirname(dirname(publication.path))
      )
    ).toBe(true);
    expect(statSync(join(publication.path, 'scripts', 'run.sh')).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(publication.path, 'scripts', 'run.sh'), 'utf8')).toBe(
      '#!/bin/sh\nprintf retained\n'
    );
    expect(f.read().payloads[0]?.payload.tree).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'scripts/run.sh', executable: true }),
      ])
    );
  });

  it('does not publish a snapshot when a descendant sync fails', () => {
    const f = snapshotFixture();
    durability.fail = (path, directory) => !directory && path.endsWith('.staging/scripts/run.sh');
    expect(f.publish).toThrow('Injected publication sync failure');
    expect(
      durability.events.some((event) => event.op === 'rename' && event.from?.endsWith('.staging'))
    ).toBe(false);
  });

  it('rejects success when the snapshot parent sync fails after rename', () => {
    const f = snapshotFixture();
    durability.fail = (path, directory) =>
      directory &&
      durability.events.some(
        (event) =>
          event.op === 'rename' && event.from?.endsWith('.staging') && dirname(event.path) === path
      );
    expect(f.publish).toThrow('Injected publication sync failure');
    const publication = durability.events.find(
      (event) => event.op === 'rename' && event.from?.endsWith('.staging')
    );
    expect(publication).toBeDefined();
    expect(existsSync(join(publication?.path as string, 'scripts', 'run.sh'))).toBe(true);
  });
});

describe('resource snapshot acknowledgement recovery', () => {
  it('does not admit catalog authority on exact retry until the visible snapshot and parent synchronize', () => {
    // Existing authority lets exact retry reach the retained snapshot; orphan-only reads fail closed.
    const f = snapshotFixture(true);
    const headBefore = readWorkspaceHeadId(f.dataRoot, f.workspaceId);
    durability.fail = (path, directory) =>
      directory &&
      durability.events.some(
        (event) =>
          event.op === 'rename' && event.from?.endsWith('.staging') && dirname(event.path) === path
      );
    expect(f.publish).toThrow('Injected publication sync failure');
    const firstPublication = durability.events.find(
      (event) => event.op === 'rename' && event.from?.endsWith('.staging')
    );
    expect(firstPublication).toBeDefined();
    const target = firstPublication?.path as string;
    const parent = dirname(target);
    expect(readFileSync(join(target, 'scripts', 'run.sh'), 'utf8')).toBe(
      '#!/bin/sh\nprintf retained\n'
    );
    expect(f.read().catalog.skills.versions).toEqual([]);
    expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(headBefore);

    durability.events.length = 0;
    durability.fail = (path, directory) => directory && path === parent;
    expect(f.publish).toThrow('Injected publication sync failure');
    expect(f.read().catalog.skills.versions).toEqual([]);
    expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).toBe(headBefore);
    expect(durability.events.some((event) => event.op === 'rename')).toBe(false);
    for (const path of [join(target, 'SKILL.md'), join(target, 'scripts', 'run.sh')]) {
      expect(
        durability.events.some(
          (event) => event.op === 'sync' && !event.directory && event.path === path
        )
      ).toBe(true);
    }

    durability.events.length = 0;
    durability.fail = undefined;
    const published = f.publish();
    const preAuthorityEvents = durability.events.slice(0, published.eventsBeforeAuthority);
    const snapshotAt = preAuthorityEvents.findLastIndex(
      (event) => event.op === 'sync' && event.directory && event.path === target
    );
    const parentAt = preAuthorityEvents.findLastIndex(
      (event) => event.op === 'sync' && event.directory && event.path === parent
    );
    expect(snapshotAt).toBeGreaterThanOrEqual(0);
    expect(parentAt).toBeGreaterThan(snapshotAt);
    expect(readWorkspaceHeadId(f.dataRoot, f.workspaceId)).not.toBe(headBefore);
    expect(durability.events.some((event) => event.op === 'rename' && event.path === target)).toBe(
      false
    );
    const retained = f.read();
    expect(retained.catalog.skills.versions).toHaveLength(1);
    expect(retained.payloads).toHaveLength(1);
    expect(retained.payloads[0]?.payload.tree).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'scripts/run.sh',
          contentBase64: Buffer.from('#!/bin/sh\nprintf retained\n').toString('base64'),
          executable: true,
        }),
      ])
    );
  });
});
