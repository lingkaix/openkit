// openkit-test-platform: posix
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  createBootReadinessSnapshot,
  isScopeAdmitted,
  withScopeAdmissionReadiness,
} from '../bootstrap/readiness.js';
import { FsStore } from '../lib/store.js';
import { createTestStore, disposeTestStore } from '../test-support/store.js';
import {
  observeSyncPublication,
  publicationSyncFailure,
  runDataRootPublicationAttempt,
  setOwnerOnlyDefaultAcl,
} from '../test-support/sync-publication.js';

import { openCoreDb, openWorkspaceDb, recordDataRootDeploymentMove } from './db.js';
import {
  coreDbPath,
  ensureConfigTemplateSurface,
  ensureLayout,
  ensureUserLayout,
  ensureWorkspaceLayout,
  readDataRootLayoutMarker,
  resolveDataRootPath,
  workspaceFileDbPath,
} from './fs-layout.js';

import { applyMigrations } from './migrate.js';
import { malformedPredecessorKeyBytes } from './test-support/data-root-admission.js';

const DEPLOYMENT_ID_PATTERN =
  /^dep_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

vi.mock('node:fs', async (load) => {
  const { publicationFileSystem } = await import('../test-support/sync-publication.js');
  return publicationFileSystem(await load<typeof import('node:fs')>());
});

/**
 * Asserts that a path exists and is a directory.
 *
 * @param path Directory path to inspect.
 */
function expectDirectory(path: string): void {
  expect(existsSync(path)).toBe(true);
  expect(statSync(path).isDirectory()).toBe(true);
}

/**
 * Lists all directories below a root in stable relative order.
 *
 * @param root Directory root to inspect.
 * @returns Relative directory paths including nested directories.
 */
function listDirectories(root: string): string[] {
  const directories: string[] = [];

  /**
   * Visits one directory and records its child directories.
   *
   * @param directory Directory to visit.
   */
  function visit(directory: string): void {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);

      if (statSync(path).isDirectory()) {
        directories.push(relative(root, path));
        visit(path);
      }
    }
  }

  visit(root);
  return directories;
}

describe('ensureLayout', () => {
  describe('boot marker durability', () => {
    async function markerPublicationFixture() {
      const parent = await mkdtemp(join(tmpdir(), 'openkit-marker-publication-'));
      onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
      const root = join(parent, 'data');
      const server = join(root, 'server');
      return { parent, root, server, markerPath: join(server, 'layout.json') };
    }

    it('completes round three warm boot under a search-only ancestor', async () => {
      const { parent, root } = await markerPublicationFixture();
      ensureLayout(root);
      const marker = readDataRootLayoutMarker(root);
      chmodSync(parent, 0o111);
      try {
        const events = observeSyncPublication();

        ensureConfigTemplateSurface(root);
        ensureLayout(root);

        expect(readDataRootLayoutMarker(root)).toEqual(marker);
        if (process.getuid?.() !== 0) {
          expect(events.some((event) => event.kind === 'sync' && event.path === parent)).toBe(
            false
          );
        }
      } finally {
        chmodSync(parent, 0o700);
      }
    });

    it('refuses a round four fresh boot retry until the existing ancestor sync succeeds', async () => {
      const { parent } = await markerPublicationFixture();
      const firstAncestor = join(parent, 'first');
      const dataRoot = join(firstAncestor, 'second', 'data');

      for (const attempt of [1, 2]) {
        const result = runDataRootPublicationAttempt({ dataRoot, faultParent: parent });
        expect(result.status, `Attempt ${attempt}. ${result.stderr}`).toBe(1);
        expect(result.stderr.trim()).toBe('EIO');
        expect(existsSync(firstAncestor)).toBe(true);
        expect(existsSync(join(dataRoot, 'server', 'layout.json'))).toBe(false);
      }

      const result = runDataRootPublicationAttempt({ dataRoot });
      expect(result.status, result.stderr).toBe(0);
      expect(readDataRootLayoutMarker(dataRoot).deploymentId).toMatch(DEPLOYMENT_ID_PATTERN);
    });

    describe('round two boot marker', () => {
      it('uses the inherited owner-only default ACL when creating the marker', async (context) => {
        const { root, server, markerPath } = await markerPublicationFixture();
        mkdirSync(server, { recursive: true });
        setOwnerOnlyDefaultAcl(server, context);
        const priorUmask = process.umask(0o022);
        try {
          ensureLayout(root);
          expect(statSync(markerPath).mode & 0o777).toBe(0o600);
        } finally {
          process.umask(priorUmask);
        }
      });

      it('honors write access to a 0444 marker and preserves explicit replacement mode bits', async () => {
        const { root, markerPath } = await markerPublicationFixture();
        const core = openCoreDb(root);
        try {
          applyMigrations(core);
        } finally {
          core.sqlite.close();
        }
        const originalBytes = readFileSync(markerPath, 'utf8');
        const firstMove = 'dep_00000000-0000-7198-9759-a2c549718546';
        chmodSync(markerPath, 0o444);

        if (process.getuid?.() === 0) {
          accessSync(markerPath, constants.W_OK);
          await recordDataRootDeploymentMove(root, firstMove);
          expect(statSync(markerPath).mode & 0o777).toBe(0o444);
        } else {
          await expect(recordDataRootDeploymentMove(root, firstMove)).rejects.toThrow(
            expect.objectContaining({ code: 'EACCES' })
          );
          expect(readFileSync(markerPath, 'utf8')).toBe(originalBytes);
        }

        chmodSync(markerPath, 0o640);
        const priorId = readDataRootLayoutMarker(root).deploymentId;
        const requestedId = 'dep_00000000-0000-7198-9759-a2c549718547';
        await recordDataRootDeploymentMove(root, requestedId);
        expect(readDataRootLayoutMarker(root)).toMatchObject({
          deploymentId: requestedId,
          predecessorDeploymentId: priorId,
        });
        expect(statSync(markerPath).mode & 0o777).toBe(0o640);
      });

      it.each([
        { phase: 'early config setup', prepare: ensureConfigTemplateSurface },
        { phase: 'layout setup', prepare: ensureLayout },
      ])(
        'stops $phase when the existing ancestor cannot commit its new child',
        async ({ prepare }) => {
          const { parent } = await markerPublicationFixture();
          const root = join(parent, 'first', 'second', 'data');
          observeSyncPublication((path) => path === parent);

          expect(() => prepare(root)).toThrow(publicationSyncFailure);

          expect(existsSync(join(root, 'config'))).toBe(false);
          expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
        }
      );
    });

    it('commits the fresh marker bytes before rename and its parent before boot succeeds', async () => {
      const { parent, root, server, markerPath } = await markerPublicationFixture();
      const events = observeSyncPublication();

      ensureLayout(root);

      const renameAt = events.findIndex(
        (event) => event.kind === 'rename' && event.path === markerPath
      );
      expect(renameAt).toBeGreaterThan(0);
      const rename = events[renameAt];
      if (rename?.kind !== 'rename') throw new Error('Missing boot marker rename.');
      const ancestors = events.slice(0, renameAt).filter((event) => event.kind === 'sync');
      expect(ancestors.map((event) => event.path)).toEqual(
        expect.arrayContaining([parent, root, rename.from])
      );
      expect(events[renameAt + 1]).toEqual({ kind: 'sync', path: server });
      const marker = readDataRootLayoutMarker(root);
      expect(marker.deploymentId).toMatch(DEPLOYMENT_ID_PATTERN);
      expect(readFileSync(markerPath, 'utf8')).toBe(`${JSON.stringify(marker, null, 2)}\n`);
    });

    it('refuses boot when the fresh marker file sync fails', async () => {
      const { root, server, markerPath } = await markerPublicationFixture();
      observeSyncPublication((path) => path.startsWith(join(server, '.layout.json.')));

      expect(() => ensureLayout(root)).toThrow(publicationSyncFailure);

      expect(existsSync(markerPath)).toBe(false);
      expect(existsSync(join(root, 'workspaces'))).toBe(false);
    });

    it('withholds boot success and retains the published identity until parent sync succeeds', async () => {
      const { root, server, markerPath } = await markerPublicationFixture();
      let fail = true;
      observeSyncPublication((path) => fail && path === server && existsSync(markerPath));

      expect(() => ensureLayout(root)).toThrow(/directory sync after rename failed/i);
      const unacknowledgedMarker = readFileSync(markerPath, 'utf8');
      expect(() => ensureLayout(root)).toThrow(publicationSyncFailure);

      fail = false;
      ensureLayout(root);
      expect(readFileSync(markerPath, 'utf8')).toBe(unacknowledgedMarker);
    });
  });

  it.each(['user', 'workspace', 'server'] as const)(
    'accepts retained %s Source registry envelopes on the next boot',
    async (ownerScope) => {
      const root = await mkdtemp(join(tmpdir(), 'openkit-layout-source-'));
      const ownerRoot =
        ownerScope === 'user'
          ? join(root, 'users', 'usr_00000000-0000-7000-8000-000000000001')
          : ownerScope === 'workspace'
            ? join(root, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001')
            : join(root, 'server');
      const directory = join(ownerRoot, 'sources', 'registry');
      try {
        mkdirSync(directory, { recursive: true });
        const path = join(directory, 'ks_00000000-0000-7000-8000-000000000001.json');
        const content = JSON.stringify({
          schemaVersion: 1,
          recordType: 'source',
          id: 'ks_00000000-0000-7000-8000-000000000001',
          ownerScope,
          lineage: {},
          createdAt: '2026-10-19T00:00:00.000Z',
          updatedAt: '2026-10-19T00:00:00.000Z',
          contentDigest: 'sha256:source',
          redactionLevel: 'none',
          sensitivity: 'internal',
          requiredFeatures: ['openkit.knowledge-owner-scope.v1'],
          extensions: {},
          futureOptionalField: 'retained',
        });
        writeFileSync(path, content);
        expect(() => ensureLayout(root)).not.toThrow();
        expect(readFileSync(path, 'utf8')).toBe(content);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it.each([
    [
      'data-root-backup',
      ['server', 'exports', 'data-root-backup', 'openkit-data-root-backup.json'],
      'drb_00000000-0000-7000-8000-000000000001',
    ],
    [
      'source',
      ['server', 'sources', 'registry', 'ks_00000000-0000-7000-8000-000000000001.json'],
      'ks_00000000-0000-7000-8000-000000000001',
    ],
    [
      'thread',
      ['server', 'threads', 'th_00000000-0000-7000-8000-000000000001', 'thread.json'],
      'th_00000000-0000-7000-8000-000000000001',
    ],
    [
      'workspace-deletion-closure',
      [
        'server',
        'exports',
        'workspace-closures',
        'ws_00000000-0000-7000-8000-000000000001',
        'wsclose_00000000-0000-7000-8000-000000000001',
        'workspace-closure.json',
      ],
      'wsclose_00000000-0000-7000-8000-000000000001',
    ],
    [
      'workspace-export',
      ['server', 'exports', 'workspace-export', 'openkit-workspace-export.json'],
      'wsexp_00000000-0000-7000-8000-000000000001',
    ],
  ] as const)(
    'refuses a server-held %s envelope with an unsupported organization owner scope',
    async (recordType, pathSegments, id) => {
      const root = await mkdtemp(join(tmpdir(), `openkit-layout-${recordType}-owner-`));
      const path = join(root, ...pathSegments);
      try {
        mkdirSync(dirname(path), { recursive: true });
        const content = JSON.stringify({
          schemaVersion: 1,
          recordType,
          id,
          ownerScope: 'organization',
          lineage: {},
          createdAt: '2026-10-19T00:00:00.000Z',
          updatedAt: '2026-10-19T00:00:00.000Z',
          contentDigest: `sha256:${recordType}`,
          redactionLevel: 'none',
          sensitivity: 'internal',
          requiredFeatures: [],
          extensions: {},
        });
        writeFileSync(path, content);
        expect(() => ensureLayout(root)).toThrow(pathSegments.join('/'));
        expect(readFileSync(path, 'utf8')).toBe(content);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('quarantines only the Workspace whose Source envelope uses organization scope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-workspace-owner-'));
    const badId = 'ws_00000000-0000-7000-8000-0000000000ba';
    const goodId = 'ws_00000000-0000-7000-8000-000000000060';
    const writeSource = (workspaceId: string, ownerScope: string, recordId: string) => {
      const directory = join(root, 'workspaces', workspaceId, 'sources', 'registry');
      mkdirSync(directory, { recursive: true });
      const path = join(directory, `${recordId}.json`);
      const content = JSON.stringify({
        schemaVersion: 1,
        recordType: 'source',
        id: recordId,
        ownerScope,
        lineage: { workspaceId },
        createdAt: '2026-10-19T00:00:00.000Z',
        updatedAt: '2026-10-19T00:00:00.000Z',
        contentDigest: 'sha256:source',
        redactionLevel: 'none',
        sensitivity: 'internal',
        requiredFeatures: [],
        extensions: {},
      });
      writeFileSync(path, content);
      return { path, content };
    };
    try {
      const bad = writeSource(badId, 'organization', 'ks_00000000-0000-7000-8000-0000000000ba');
      const good = writeSource(goodId, 'workspace', 'ks_00000000-0000-7000-8000-000000000060');
      expect(() => ensureLayout(root)).not.toThrow();
      expect(isScopeAdmitted(root, 'workspace', badId)).toBe(false);
      expect(isScopeAdmitted(root, 'workspace', goodId)).toBe(true);
      expect(() => ensureWorkspaceLayout(root, badId)).toThrow('quarantined; check=layout');
      expect(() => ensureWorkspaceLayout(root, goodId)).not.toThrow();
      expect(readFileSync(bad.path, 'utf8')).toBe(bad.content);
      expect(readFileSync(good.path, 'utf8')).toBe(good.content);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates v0.0.3 runtime directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureLayout(root);

    for (const path of [
      join(root, 'config'),
      join(root, 'config', 'providers'),
      join(root, 'local'),
      join(root, 'server'),
      join(root, 'logs'),
    ]) {
      expectDirectory(path);
    }
  });

  it('creates the owner-independent workspace root without an owner-nested workspace tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureLayout(root);

    for (const path of [join(root, 'config', 'agents'), join(root, 'workspaces')]) {
      expectDirectory(path);
    }
    expect(
      existsSync(join(root, 'users', 'usr_00000000-0000-7000-8000-000000000001', 'workspaces'))
    ).toBe(false);
  });

  it('is idempotent across repeated calls', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    const first = ensureLayout(root);
    const firstDirectories = listDirectories(root);
    const second = ensureLayout(root);

    expect(first).toEqual(second);
    expect(firstDirectories).toEqual(listDirectories(root));
    expect(existsSync(root)).toBe(true);
    expect(firstDirectories).toEqual([
      'config',
      'config/agents',
      'config/providers',
      'local',
      'logs',
      'server',
      'server/db',
      'server/evidence',
      'server/exports',
      'server/files',
      'server/logs',
      'server/migrations',
      'server/runtime',
      'server/runtime/agents',
      'server/runtime/config',
      'server/runtime/sessions',
      'server/vault',
      'server/vendor',
      'server/vendor/models.dev',
      'users',
      'workspaces',
    ]);
  });

  it('preserves managed Codex runtime scratch across repeated layout checks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-codex-scratch-'));
    const codexHome = join(
      root,
      'server',
      'files',
      'oauth',
      'openai-codex',
      'accounts',
      'default',
      'codex-home'
    );
    const sentinelPath = join(codexHome, 'tmp', 'sentinel.txt');

    mkdirSync(join(codexHome, 'tmp'), { recursive: true });
    writeFileSync(sentinelPath, 'preserve managed Codex runtime scratch\n');

    ensureLayout(root);
    ensureLayout(root);
    expect(readFileSync(sentinelPath, 'utf8')).toBe('preserve managed Codex runtime scratch\n');
  });

  it('creates stable distinct deployment identities for fresh data roots', async () => {
    const firstRoot = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const secondRoot = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureLayout(firstRoot);
    ensureLayout(secondRoot);
    const firstMarker = readDataRootLayoutMarker(firstRoot);
    const secondMarker = readDataRootLayoutMarker(secondRoot);

    expect(firstMarker.deploymentId).toMatch(DEPLOYMENT_ID_PATTERN);
    expect(secondMarker.deploymentId).toMatch(DEPLOYMENT_ID_PATTERN);
    expect(secondMarker.deploymentId).not.toBe(firstMarker.deploymentId);
    ensureLayout(firstRoot);
    expect(readDataRootLayoutMarker(firstRoot)).toEqual(firstMarker);
    expect(readFileSync(join(firstRoot, 'server', 'layout.json'), 'utf8')).toContain(
      '"layoutVersion": 1'
    );
  });

  it('records deployment id changes with predecessor lineage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    const core = openCoreDb(root);
    try {
      applyMigrations(core);
    } finally {
      core.sqlite.close();
    }
    const originalDeploymentId = readDataRootLayoutMarker(root).deploymentId;
    const marker = await recordDataRootDeploymentMove(
      root,
      'dep_00000000-0000-7198-9759-a2c549718546'
    );

    expect(marker).toEqual({
      schemaVersion: 1,
      layoutVersion: 1,
      deploymentId: 'dep_00000000-0000-7198-9759-a2c549718546',
      predecessorDeploymentId: originalDeploymentId,
    });
    expect(readDataRootLayoutMarker(root)).toEqual(marker);
  });

  it.each([
    { schemaVersion: 1, layoutVersion: 1 },
    {
      schemaVersion: 1,
      layoutVersion: 2,
      deploymentId: 'dep_00000000-0000-7198-9759-a2c549718546',
    },
  ])('refuses incompatible layouts without rewriting the marker', async (marker) => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    mkdirSync(join(root, 'server'), { recursive: true });
    const markerPath = join(root, 'server', 'layout.json');
    const originalBytes = `${JSON.stringify(marker, null, 2)}\n`;
    writeFileSync(markerPath, originalBytes);

    expect(() => ensureLayout(root)).toThrow(
      expect.objectContaining({
        code: 'data_root_layout_unsupported',
        message: expect.stringContaining('A fresh v0.2.0 installation is required.'),
      })
    );
    expect(readFileSync(markerPath, 'utf8')).toBe(originalBytes);
    expect(existsSync(join(root, 'workspaces'))).toBe(false);
  });

  it.each(['malformed JSON', 'a self-predecessor', 'malformed UTF-8'])(
    'refuses a layout marker with %s before creating layout directories',
    async (problem) => {
      const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const server = join(root, 'server');
      mkdirSync(server);
      const markerPath = join(server, 'layout.json');
      const deploymentId = 'dep_00000000-0000-7000-8000-000000000001';
      const marker = { schemaVersion: 1, layoutVersion: 1, deploymentId } as const;
      let originalBytes: Buffer;
      if (problem === 'malformed JSON') {
        originalBytes = Buffer.from('{"fixture-only-marker":');
      } else if (problem === 'malformed UTF-8') {
        originalBytes = malformedPredecessorKeyBytes({
          ...marker,
          predecessorDeploymentId: 'dep_00000000-0000-7000-8000-000000000002',
        });
      } else {
        originalBytes = Buffer.from(
          JSON.stringify({ ...marker, predecessorDeploymentId: deploymentId })
        );
      }
      writeFileSync(markerPath, originalBytes);

      expect(() => ensureLayout(root)).toThrow(
        expect.objectContaining({ code: 'data_root_layout_unsupported' })
      );
      expect(readFileSync(markerPath)).toEqual(originalBytes);
      expect(readdirSync(root)).toEqual(['server']);
      expect(readdirSync(server)).toEqual(['layout.json']);
    }
  );

  it('accepts a valid replacement character in an additive layout marker field', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const server = join(root, 'server');
    mkdirSync(server);
    const markerPath = join(server, 'layout.json');
    const marker = {
      schemaVersion: 1,
      layoutVersion: 1,
      deploymentId: 'dep_00000000-0000-7000-8000-000000000001',
      predecessorDeploymentId: 'dep_00000000-0000-7000-8000-000000000002',
      additional: '\uFFFD',
    };
    const bytes = Buffer.from(JSON.stringify(marker));
    writeFileSync(markerPath, bytes);

    ensureLayout(root);

    expect(readDataRootLayoutMarker(root)).toMatchObject({
      deploymentId: marker.deploymentId,
      predecessorDeploymentId: marker.predecessorDeploymentId,
    });
    expect(readFileSync(markerPath)).toEqual(bytes);
  });

  it('reports a missing layout marker as absence, not as an unsupported layout', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const markerPath = join(root, 'server', 'layout.json');
    // The read interface keeps the readable absence error. Access denial is a different fault.
    expect(() => readDataRootLayoutMarker(root)).toThrow(
      expect.objectContaining({ code: 'ENOENT' })
    );
    expect(existsSync(markerPath)).toBe(false);
    expect(existsSync(join(root, 'workspaces'))).toBe(false);
  });

  it.runIf(process.platform === 'linux')(
    'refuses a directory occupying the layout marker without replacing it',
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
      onTestFinished(() => rmSync(root, { recursive: true, force: true }));
      const markerPath = join(root, 'server', 'layout.json');
      mkdirSync(markerPath, { recursive: true });
      const retainedPath = join(markerPath, 'retained-marker.json');
      const retained = Buffer.from(
        '{"schemaVersion":1,"layoutVersion":1,"kept":"original-directory-marker"}\n'
      );
      writeFileSync(retainedPath, retained);

      expect(() => ensureLayout(root)).toThrow(expect.objectContaining({ code: 'EISDIR' }));
      expect(readFileSync(retainedPath)).toEqual(retained);
      expect(statSync(markerPath).isDirectory()).toBe(true);
      expect(existsSync(join(root, 'workspaces'))).toBe(false);
      expect(readdirSync(root).filter((name) => name !== 'server')).toEqual([]);
    }
  );

  it('fails closed on an incompatible data-root layout marker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureLayout(root);
    writeFileSync(
      join(root, 'server', 'layout.json'),
      `${JSON.stringify({ schemaVersion: 1, layoutVersion: 999 }, null, 2)}\n`
    );

    expect(() => ensureLayout(root)).toThrow(/Unsupported DATA_ROOT layout version/);
  });

  it('rejects a predecessor marker before creating the Workspace root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    mkdirSync(join(root, 'server'), { recursive: true });
    writeFileSync(
      join(root, 'server', 'layout.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        layoutVersion: 2,
        deploymentId: 'dep_00000000-0000-703d-a440-69be2389c753',
      })}\n`
    );

    expect(() => ensureLayout(root)).toThrow(/Unsupported DATA_ROOT layout version/);
    expect(existsSync(join(root, 'workspaces'))).toBe(false);
  });

  it('fails closed when the legacy root core database exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    writeFileSync(join(root, 'core.sqlite'), '');

    expect(() => ensureLayout(root)).toThrow(/legacy root core database/);
    expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  });

  it('fails closed when a legacy workspace memory directory exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    mkdirSync(
      join(
        root,
        'users',
        'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        'workspaces',
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        'memory'
      ),
      {
        recursive: true,
      }
    );

    expect(() => ensureLayout(root)).toThrow(/legacy workspace memory directory/);
  });

  it('fails closed when a legacy workspace store snapshot exists', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const storePath = join(
      root,
      'users',
      'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
      'workspaces',
      'ws_00000000-0000-73c3-900f-8d310e4ba201',
      'store.json'
    );
    const legacySnapshot = '{"legacy":true}\n';

    mkdirSync(
      join(
        root,
        'users',
        'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
        'workspaces',
        'ws_00000000-0000-73c3-900f-8d310e4ba201'
      ),
      { recursive: true }
    );
    writeFileSync(storePath, legacySnapshot);

    expect(() => ensureLayout(root)).toThrow(/Unsupported legacy workspace store snapshot/);
    expect(readFileSync(storePath, 'utf8')).toBe(legacySnapshot);
  });

  it('fails closed when canonical database filenames appear under the wrong owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    mkdirSync(join(root, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201', 'db'), {
      recursive: true,
    });
    writeFileSync(
      join(root, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201', 'db', 'core.sqlite'),
      ''
    );

    expect(() => ensureLayout(root)).toThrow(/database ownership violation/);
  });

  it('admits a portable SQLite member only at its canonical Workspace backup location', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    ensureLayout(root);
    const pool = join(
      root,
      'server',
      'backups',
      'workspaces',
      'ws_00000000-0000-73c3-900f-8d310e4ba201'
    );
    const backup = join(pool, 'wsbak_00000000-0000-7000-8000-000000000001', 'db');
    mkdirSync(backup, { recursive: true });
    writeFileSync(join(backup, 'workspace.sqlite'), 'retained backup member');
    const misplaced = join(pool, 'unowned', 'db');
    mkdirSync(misplaced, { recursive: true });
    writeFileSync(join(misplaced, 'workspace.sqlite'), 'unowned database');

    expect(() => ensureLayout(root)).toThrow(/database ownership violation: .*unowned/);
    rmSync(misplaced, { recursive: true });
    expect(() => ensureLayout(root)).not.toThrow();
    expect(readFileSync(join(backup, 'workspace.sqlite'), 'utf8')).toBe('retained backup member');
  });

  it('selects generation one before registration only in a provisioned Data Root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    ensureLayout(root);
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const workspace = join(root, 'workspaces', workspaceId);
    expect(workspaceFileDbPath(workspace, workspaceId)).toBe(
      join(workspace, 'db', `ws_${workspaceId}.gen_1.sqlite`)
    );
    const isolated = join(root, 'capture', 'workspaces', workspaceId);
    expect(workspaceFileDbPath(isolated, workspaceId)).toBe(
      join(isolated, 'db', 'workspace.sqlite')
    );
  });

  it('allows canonical database filenames under their owning scopes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    // The marker is published while the root is empty. The owned filenames come after it.
    ensureLayout(root);

    mkdirSync(join(root, 'server', 'db'), { recursive: true });
    mkdirSync(join(root, 'users', 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b', 'db'), {
      recursive: true,
    });
    mkdirSync(join(root, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201', 'db'), {
      recursive: true,
    });
    writeFileSync(join(root, 'server', 'db', 'core.sqlite'), '');
    writeFileSync(
      join(root, 'users', 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b', 'db', 'user.sqlite'),
      ''
    );
    writeFileSync(
      join(root, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201', 'db', 'workspace.sqlite'),
      ''
    );

    expect(() => ensureLayout(root)).not.toThrow();
  });

  it('contains an unknown Workspace canonical record envelope without blocking a healthy sibling', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    mkdirSync(join(root, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201', 'evidence'), {
      recursive: true,
    });
    writeFileSync(
      join(
        root,
        'workspaces',
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        'evidence',
        'future.json'
      ),
      `${JSON.stringify({
        schemaVersion: 1,
        recordType: 'future-canonical-family',
        id: 'future_1',
        ownerScope: 'workspace',
        lineage: { workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201' },
        createdAt: '2026-07-07T00:00:00.000Z',
        updatedAt: '2026-07-07T00:00:00.000Z',
        contentDigest: 'sha256:future',
        redactionLevel: 'none',
        sensitivity: 'internal',
        requiredFeatures: [],
      })}\n`
    );

    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const recordPath = join(root, 'workspaces', workspaceId, 'evidence', 'future.json');
    const originalBytes = readFileSync(recordPath);
    const siblingId = 'ws_00000000-0000-7490-845b-dcfa3ee49925';
    const sibling = openWorkspaceDb(root, siblingId);
    sibling.sqlite.close();

    expect(() => ensureLayout(root)).not.toThrow();
    expect(() => openWorkspaceDb(root, workspaceId).sqlite.close()).toThrow();
    const healthy = openWorkspaceDb(root, siblingId);
    try {
      expect(healthy.sqlite.prepare('SELECT 1 AS ready').get()).toEqual({ ready: 1 });
    } finally {
      healthy.sqlite.close();
    }
    expect(readFileSync(recordPath)).toEqual(originalBytes);
    expect(readdirSync(join(root, 'workspaces', workspaceId))).toEqual(['evidence']);
  });

  it('names an unsupported feature in scoped boot readiness without exposing retained payload', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-feature-'));
    const workspaceId = 'ws_00000000-0000-73c3-900f-8d310e4ba201';
    const siblingId = 'ws_00000000-0000-7490-845b-dcfa3ee49925';
    const directory = join(root, 'workspaces', workspaceId, 'sources', 'registry');
    try {
      const sibling = openWorkspaceDb(root, siblingId);
      sibling.sqlite.close();
      mkdirSync(directory, { recursive: true });
      const path = join(directory, 'ks_00000000-0000-7000-8000-000000000001.json');
      const originalBytes = JSON.stringify({
        schemaVersion: 1,
        recordType: 'source',
        id: 'ks_00000000-0000-7000-8000-000000000001',
        ownerScope: 'workspace',
        lineage: { workspaceId },
        createdAt: '2026-07-07T00:00:00.000Z',
        updatedAt: '2026-07-07T00:00:00.000Z',
        contentDigest: 'sha256:source',
        redactionLevel: 'none',
        sensitivity: 'internal',
        requiredFeatures: ['workspace.mount.future'],
        futureOptionalField: 'retained-payload-must-not-be-diagnostic',
      });
      writeFileSync(path, originalBytes);
      expect(() => ensureLayout(root)).not.toThrow();
      expect(isScopeAdmitted(root, 'workspace', workspaceId)).toBe(false);
      expect(isScopeAdmitted(root, 'workspace', siblingId)).toBe(true);
      const readiness = withScopeAdmissionReadiness(createBootReadinessSnapshot(), root);
      expect(readiness.acceptingProductWork).toBe(true);
      expect(readiness.overall).toBe('degraded');
      const diagnostics = JSON.stringify(readiness.subsystems.storage.reasons);
      expect(diagnostics).toContain('workspace.mount.future');
      expect(diagnostics).not.toContain('retained-payload-must-not-be-diagnostic');
      expect(diagnostics).not.toContain(root);
      expect(readFileSync(path, 'utf8')).toBe(originalBytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when a canonical record envelope requires unsupported features', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    mkdirSync(join(root, 'server', 'exports'), { recursive: true });
    writeFileSync(
      join(root, 'server', 'exports', 'workspace-export.json'),
      `${JSON.stringify({
        schemaVersion: 1,
        recordType: 'workspace-export',
        id: 'export_1',
        ownerScope: 'workspace',
        lineage: { workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201' },
        createdAt: '2026-07-07T00:00:00.000Z',
        updatedAt: '2026-07-07T00:00:00.000Z',
        contentDigest: 'sha256:export',
        redactionLevel: 'none',
        sensitivity: 'internal',
        requiredFeatures: ['workspace.mount.future'],
      })}\n`
    );

    const recordPath = join(root, 'server', 'exports', 'workspace-export.json');
    const originalBytes = readFileSync(recordPath);
    // This server-owned path remains a whole-server refusal, not Workspace quarantine.
    expect(() => ensureLayout(root)).toThrow(
      /server\/exports\/workspace-export\.json[\s\S]*workspace\.mount\.future/
    );
    expect(readFileSync(recordPath)).toEqual(originalBytes);
    expect(readdirSync(join(root, 'server', 'exports'))).toEqual(['workspace-export.json']);
  });

  it.each([
    [
      'aep-snapshot',
      'workspaces/ws_00000000-0000-7c7e-8bee-4b823f4bb792/runtime/agent-sessions/session/aep-snapshots/snapshot.json',
    ],
    ['workspace-markdown', 'workspaces/ws_00000000-0000-7c7e-8bee-4b823f4bb792/files/README.md'],
    [
      'backend-raw-stream',
      'workspaces/ws_00000000-0000-7c7e-8bee-4b823f4bb792/evidence/backend/evb_stream/raw/stream-0000.jsonl',
    ],
    [
      'workspace-skill-snapshot',
      'workspaces/ws_00000000-0000-7c7e-8bee-4b823f4bb792/catalog/skill-snapshots/skill_demo/deadbeef/SKILL.md',
    ],
    ['server-skill-snapshot', 'server/catalog/skill-snapshots/skill_server/cafe/SKILL.md'],
    [
      'workspace-plugin-snapshot',
      'workspaces/ws_00000000-0000-7c7e-8bee-4b823f4bb792/catalog/plugin-snapshots/plugin_demo/deadbeef/plugin.json',
    ],
    ['server-plugin-snapshot', 'server/catalog/plugin-snapshots/plugin_server/babe/plugin.json'],
  ] as const)(
    'allows a data-root mention in %s content during verification and Workspace open',
    async (kind, relativePath) => {
      const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
      ensureWorkspaceLayout(root, 'ws_00000000-0000-7c7e-8bee-4b823f4bb792');
      const record = join(root, relativePath);
      const content =
        kind === 'aep-snapshot'
          ? JSON.stringify({
              snapshot: {
                extensions: { openkit: { turnInput: `The deployment data root is ${root}.` } },
              },
            })
          : relativePath.endsWith('.md')
            ? `# Deployment\nThe deployment data root is ${root}.\n`
            : `${JSON.stringify({ cwd: root })}\n`;
      mkdirSync(join(record, '..'), { recursive: true });
      writeFileSync(record, content);
      expect(() => ensureLayout(root)).not.toThrow();
      const db = openWorkspaceDb(root, 'ws_00000000-0000-7c7e-8bee-4b823f4bb792');
      try {
        expect(db.sqlite.prepare('SELECT 1 AS ready').get()).toEqual({ ready: 1 });
        expect(readFileSync(record, 'utf8')).toBe(content);
      } finally {
        db.sqlite.close();
      }
    }
  );

  it('creates the target server-owned runtime tree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const paths = ensureLayout(root);

    for (const path of [
      paths.serverFiles,
      paths.serverDb,
      paths.serverEvidence,
      paths.serverExports,
      paths.serverLogs,
      paths.serverRuntime,
      paths.serverRuntimeConfig,
      paths.serverRuntimeAgents,
      paths.serverRuntimeSessions,
      paths.serverVault,
      paths.serverMigrations,
      paths.serverVendor,
      paths.serverModelsDev,
    ]) {
      expectDirectory(path);
    }
  });

  it('creates the server vault directory with owner-only permissions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const paths = ensureLayout(root);

    expect(statSync(paths.serverVault).mode & 0o777).toBe(0o700);
  });

  it('repairs an empty broad-permission server vault directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const serverVault = join(root, 'server', 'vault');
    mkdirSync(serverVault, { recursive: true });
    chmodSync(serverVault, 0o755);

    ensureLayout(root);

    expect(statSync(serverVault).mode & 0o777).toBe(0o700);
  });

  it('fails closed when a non-empty server vault directory has broad permissions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const serverVault = join(root, 'server', 'vault');
    mkdirSync(serverVault, { recursive: true });
    writeFileSync(join(serverVault, 'header.json'), '{}\n');
    chmodSync(serverVault, 0o755);

    expect(() => ensureLayout(root)).toThrow(/Vault store directory must use 0700 permissions/);
  });

  it('creates user and owner-independent workspace skeletons without overwriting files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const userPaths = ensureUserLayout(root, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');
    const workspacePaths = ensureWorkspaceLayout(root, 'ws_00000000-0000-73c3-900f-8d310e4ba201');
    const operatorFile = join(workspacePaths.data, 'operator.txt');

    writeFileSync(operatorFile, 'operator-data\n');
    ensureUserLayout(root, 'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b');
    ensureWorkspaceLayout(root, 'ws_00000000-0000-73c3-900f-8d310e4ba201');

    for (const path of [
      userPaths.files,
      userPaths.data,
      userPaths.logs,
      userPaths.config,
      userPaths.db,
      workspacePaths.db,
      workspacePaths.logs,
      workspacePaths.artifacts,
      workspacePaths.knowledge,
      workspacePaths.sources,
      workspacePaths.reviews,
      workspacePaths.reviewsWorkspace,
      workspacePaths.evidence,
      workspacePaths.evidenceBundles,
      workspacePaths.evidenceBackend,
      workspacePaths.indexes,
      workspacePaths.catalog,
      workspacePaths.catalogSkillSnapshots,
      workspacePaths.catalogPluginSnapshots,
      workspacePaths.catalogMcpData,
      workspacePaths.lightApps,
      workspacePaths.threads,
      workspacePaths.runtime,
      workspacePaths.runtimeAgentSessions,
      workspacePaths.logsNanocore,
      workspacePaths.logsWorker,
    ]) {
      expectDirectory(path);
    }
    expect(workspacePaths.root).toBe(
      join(root, 'workspaces', 'ws_00000000-0000-73c3-900f-8d310e4ba201')
    );
    expect(
      existsSync(
        join(
          root,
          'users',
          'usr_00000000-0000-7e68-8ab1-8dcac1be1b5b',
          'workspaces',
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      )
    ).toBe(false);
    expect(readFileSync(operatorFile, 'utf8')).toBe('operator-data\n');
  });

  it('creates ownership-scoped db directories', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureLayout(root);

    expectDirectory(join(root, 'server', 'db'));
    expect(readdirSync(join(root, 'users'))).toEqual([]);
    const userId = 'usr_00000000-0000-7000-8000-000000000001';
    ensureUserLayout(root, userId);
    expectDirectory(join(root, 'users', userId, 'db'));
  });

  it('keeps core.sqlite under the server ownership scope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureLayout(root);

    const core = openCoreDb(root);

    try {
      expect(existsSync(coreDbPath(root))).toBe(true);
      expect(existsSync(join(root, 'core.sqlite'))).toBe(false);
    } finally {
      core.sqlite.close();
    }
  });

  it('copies provider templates without overwriting existing profiles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const profilePath = join(root, 'config', 'providers', 'openai-default.provider.jsonc');

    ensureLayout(root);

    expect(existsSync(profilePath)).toBe(true);

    writeFileSync(profilePath, '{ "id": "custom" }\n');
    ensureLayout(root);

    expect(readFileSync(profilePath, 'utf8')).toBe('{ "id": "custom" }\n');
  });

  it('prepares config templates before storage layout verification', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    ensureConfigTemplateSurface(root);

    expect(existsSync(join(root, 'config', 'server.jsonc'))).toBe(true);
    expect(existsSync(join(root, 'config', 'gateway.jsonc'))).toBe(true);
    expect(existsSync(join(root, 'config', 'internal-role-profiles.jsonc'))).toBe(true);
    expect(existsSync(join(root, 'config', 'providers', 'openai-default.provider.jsonc'))).toBe(
      true
    );
    expect(
      existsSync(join(root, 'config', 'providers', 'openai-compatible-custom.provider.jsonc'))
    ).toBe(false);
    expect(
      existsSync(
        join(root, 'config', 'providers', 'openai-compatible-custom.provider.jsonc.example')
      )
    ).toBe(true);
    expect(existsSync(join(root, 'config', 'agents', 'codex.agent.jsonc'))).toBe(true);
    expect(readFileSync(join(root, 'config', 'agents', 'codex.agent.jsonc'), 'utf8')).toContain(
      '"kind": "reference"'
    );
    expect(existsSync(join(root, 'server', 'layout.json'))).toBe(false);
  });

  it('copies missing provider templates without overwriting operator profiles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const providersRoot = join(root, 'config', 'providers');
    const operatorPath = join(providersRoot, 'operator.provider.jsonc');

    ensureLayout(root);
    writeFileSync(operatorPath, '{ "id": "operator" }\n');
    rmSync(join(providersRoot, 'openrouter-default.provider.jsonc'));
    ensureLayout(root);

    expect(readFileSync(operatorPath, 'utf8')).toBe('{ "id": "operator" }\n');
    expect(existsSync(join(providersRoot, 'openrouter-default.provider.jsonc'))).toBe(true);
    expect(existsSync(join(providersRoot, 'README.md'))).toBe(false);
  });

  it('copies the root config template without overwriting local config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const configPath = join(root, 'config', 'server.jsonc');

    ensureLayout(root);

    expect(existsSync(configPath)).toBe(true);
    expect(readFileSync(configPath, 'utf8')).toContain('defaultAgentId');
    expect(readFileSync(join(root, 'config', 'gateway.jsonc'), 'utf8')).toContain(
      'defaultLogicalModelId'
    );

    writeFileSync(configPath, '{ "mode": "server" }\n');
    ensureLayout(root);

    expect(readFileSync(configPath, 'utf8')).toBe('{ "mode": "server" }\n');
  });

  it('copies agent templates without overwriting existing manifests', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const codexPath = join(root, 'config', 'agents', 'codex.agent.jsonc');
    const opencodePath = join(root, 'config', 'agents', 'opencode-server.agent.jsonc');

    ensureLayout(root);

    expect(existsSync(codexPath)).toBe(true);
    expect(existsSync(opencodePath)).toBe(true);

    writeFileSync(codexPath, '{ "id": "custom" }\n');
    ensureLayout(root);

    expect(readFileSync(codexPath, 'utf8')).toBe('{ "id": "custom" }\n');
  });

  it('does not restore deleted templates once a config directory is populated', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));
    const codexPath = join(root, 'config', 'agents', 'codex.agent.jsonc');
    const opencodePath = join(root, 'config', 'agents', 'opencode-server.agent.jsonc');

    ensureLayout(root);

    rmSync(opencodePath);
    ensureLayout(root);

    expect(existsSync(opencodePath)).toBe(false);
    expect(existsSync(codexPath)).toBe(true);
  });
});

describe('resolveDataRootPath', () => {
  it('resolves relative paths below DATA_ROOT', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    expect(resolveDataRootPath(root, 'users', 'usr_00000000-0000-7000-8000-000000000001')).toBe(
      join(root, 'users', 'usr_00000000-0000-7000-8000-000000000001')
    );
  });

  it('rejects absolute path input', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    expect(() => resolveDataRootPath(root, '/etc/passwd')).toThrow(/absolute/);
  });

  it('rejects parent-directory escapes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'openkit-layout-'));

    expect(() => resolveDataRootPath(root, 'users', '..', 'outside')).toThrow(/parent/);
    expect(() => resolveDataRootPath(root, 'users/../outside')).toThrow(/parent/);
  });
});

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await disposeTestStore(root);
});

describe('workspace layout symbolic-link boundaries', () => {
  it('rejects a linked workspace before inspecting its external records', () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-linked-workspace-load-'));
    roots.push(dataRoot);
    createTestStore({ dataRoot });
    const outsideRoot = mkdtempSync(join(tmpdir(), 'openkit-linked-workspace-outside-'));
    roots.push(outsideRoot);
    const workspacesRoot = join(dataRoot, 'workspaces');

    writeFileSync(join(outsideRoot, 'store.json'), '{"external":true}\n');
    symlinkSync(
      outsideRoot,
      join(workspacesRoot, 'ws_00000000-0000-7e1c-a673-731dfd2cab6a'),
      'dir'
    );

    expect(() => new FsStore({ dataRoot })).toThrow(/symbolic link/i);
    expect(readdirSync(outsideRoot)).toEqual(['store.json']);
    expect(readFileSync(join(outsideRoot, 'store.json'), 'utf8')).toBe('{"external":true}\n');
  });

  it.each(['logs', 'evidence'] as const)(
    'rejects a linked workspace %s directory without creating outside children',
    async (name) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-linked-workspace-write-'));
      roots.push(dataRoot);
      const store = createTestStore({ dataRoot });
      const workspace = await store.createWorkspace('Linked workspace write');
      const workspaceRoot = join(dataRoot, 'workspaces', workspace.id);
      const outsideRoot = mkdtempSync(join(tmpdir(), 'openkit-linked-layout-outside-'));
      roots.push(outsideRoot);

      writeFileSync(join(outsideRoot, 'sentinel.txt'), 'untouched');
      rmSync(join(workspaceRoot, name), { recursive: true });
      symlinkSync(outsideRoot, join(workspaceRoot, name), 'dir');

      // Layout creation owns the logs/evidence child writes; native Workspace metadata no longer does.
      expect(() => ensureWorkspaceLayout(dataRoot, workspace.id)).toThrow(/symbolic link/i);
      expect(readdirSync(outsideRoot)).toEqual(['sentinel.txt']);
      expect(readFileSync(join(outsideRoot, 'sentinel.txt'), 'utf8')).toBe('untouched');
    }
  );
});
