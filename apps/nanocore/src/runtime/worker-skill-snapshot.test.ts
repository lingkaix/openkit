import { createHash } from 'node:crypto';
import fs, { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CatalogContentUnavailableError,
  CatalogIntegrityError,
  CatalogNotFoundError,
  type CatalogTreeFile,
  importWorkspaceSkill,
  loadWorkspaceResourceCatalog,
  publishWorkspaceResourceCatalog,
  purgeWorkspaceSkillVersion,
  removeWorkspaceSkill,
  setWorkspaceSkillPin,
  skillSnapshotPath,
} from '../catalog/resource-catalog.js';
import {
  createInMemoryRuntimeConfigSnapshot,
  loadRuntimeConfig,
} from '../config/runtime-config.js';
import type { FsStore } from '../lib/store.js';
import { ProviderRegistry } from '../providers/registry.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb } from '../storage/db.js';
import { applyMigrations } from '../storage/migrate.js';
import { requireNanoHostSnapshot } from '../storage/nanohost-observation.js';
import {
  createTestAgentSetup,
  createTestGatewayConfig,
} from '../test-support/agent-environment.js';
import {
  createDemoStore,
  createDemoWorkspaceForUser,
  DEMO_THREAD_ID,
  DEMO_WORKSPACE_ID,
} from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import {
  createNativeFactoryCoreDb,
  originalLaunch,
  publishFactoryAdmission,
  readFactoryWorkspaceBindings,
} from '../test-support/native-factory-admission.js';
import { createNativeTaskAdmissionFixture } from '../test-support/native-task-admission.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { createTestQueueEntry } from '../test-support/scheduler-admissions.js';
import { closeTestCoreDb, createTestWorkspaceDb, disposeTestStore } from '../test-support/store.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { requireAgentEnvironmentPackageSnapshot } from './aep-snapshot-ledger.js';
import type { readResidentWorker } from './nanohost-attempt-records.js';
import {
  prepareNanoHostContextPackageImports,
  type WorkerGovernanceBackend,
} from './worker-governance-backend.js';
import { WorkerGovernanceTurnExecutor } from './worker-governance-turn-executor.js';
import type { listWorkerStorageBindings } from './worker-storage-bindings.js';

const SKILL_BODY = Buffer.from(
  '---\nname: repo-guidelines\ndescription: Repository guidance.\n---\nRead supporting.bin and run.sh.\n'
);
const SUPPORTING_BODY = Buffer.from([0, 255, 128, 13, 10, 65]);
const SCRIPT_BODY = Buffer.from('#!/bin/sh\nprintf exact\\n\n');

/** Complete retained Skill tree, including binary/empty files, executability and an empty directory. */
function skillTree(body = SKILL_BODY): CatalogTreeFile[] {
  return [
    { kind: 'file', path: 'SKILL.md', contentBase64: body.toString('base64') },
    { kind: 'directory', path: 'empty-dir' },
    { kind: 'file', path: 'empty-file' },
    {
      kind: 'file',
      path: 'run.sh',
      executable: true,
      contentBase64: SCRIPT_BODY.toString('base64'),
    },
    { kind: 'file', path: 'supporting.bin', contentBase64: SUPPORTING_BODY.toString('base64') },
  ];
}

describe('exact retained Worker Skill delivery', () => {
  let coreDb: ReturnType<typeof openCoreDb>;
  let store: Awaited<ReturnType<typeof createDemoStore>>;
  let turn: Awaited<ReturnType<typeof store.createTurn>>;
  let first: ReturnType<typeof importWorkspaceSkill>;
  let environmentPackage: AgentEnvironmentPackage;
  let userId: string;
  let launchId: string;
  const agentSetup = createTestAgentSetup({ skillIds: ['repo-guidelines'] });

  /** Resolves the current/pinned selection through the real AEP owner. */
  async function resolvePackage(selectedSetup = agentSetup): Promise<AgentEnvironmentPackage> {
    return AgentEnvironmentPackageSchema.parse(
      await resolveAgentEnvironmentPackage({
        captureCoverage: { scope: 'server', value: 'off' },
        agentSetup: selectedSetup,
        launchId,
        backend: { kind: 'openshell' },
        coreDb,
        createdAt: '2026-10-05T00:00:00.000Z',
        requestId: null,
        turn,
        triggerActor: turn.triggerActor,
        workspaceRoots: [],
      })
    );
  }

  /** Publishes a newer exact version without changing the admitted package. */
  function advanceDefault() {
    const catalog = loadWorkspaceResourceCatalog(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
    return importWorkspaceSkill({
      activate: true,
      baseDigest: first.version.digest,
      createdAt: '2026-10-06T00:00:00.000Z',
      dataRoot: coreDb.dataRoot,
      displayName: 'Repo guidelines',
      expectedRevision: catalog.revision,
      producer: { id: userId, kind: 'user' },
      tree: skillTree(Buffer.concat([SKILL_BODY, Buffer.from('New instructions.\n')])),
      workspaceId: workspaceIdForOwner(turn.owner),
    });
  }

  /** Imports through the public native preparation boundary after reopening catalog authority. */
  function prepare(candidate = environmentPackage) {
    return prepareNanoHostContextPackageImports(candidate, {
      dataRoot: coreDb.dataRoot,
      workspaceRoots: [],
    });
  }

  beforeEach(async () => {
    coreDb = openCoreDb(mkdtempSync(join(tmpdir(), 'openkit-exact-worker-skill-')));
    applyMigrations(coreDb);
    userId = ensureLocalUser(coreDb);
    launchId = allocateEntityId('launch');
    const demo = createDemoWorkspaceForUser(userId);
    store = await createDemoStore({ dataRoot: coreDb.dataRoot }, userId);
    turn = await store.createTurn(demo.workspace.id, demo.thread.id, 'Use exact retained Skill', {
      kind: 'user',
      id: userId,
    });
    first = importWorkspaceSkill({
      activate: true,
      createdAt: '2026-10-05T00:00:00.000Z',
      dataRoot: coreDb.dataRoot,
      displayName: 'Repo guidelines',
      expectedRevision: 0,
      producer: { id: userId, kind: 'user' },
      tree: skillTree(),
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    environmentPackage = await resolvePackage();
  }, 60_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await disposeTestStore(coreDb.dataRoot, coreDb);
  });

  it('uses the composed setup exact version before a Workspace pin without changing shared selection', async () => {
    const next = advanceDefault();
    setWorkspaceSkillPin({
      dataRoot: coreDb.dataRoot,
      workspaceId: workspaceIdForOwner(turn.owner),
      entryId: 'repo-guidelines',
      digest: next.version.digest,
      expectedRevision: next.catalog.revision,
    });
    const prior = loadWorkspaceResourceCatalog(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
    const exactSetup = createTestAgentSetup({ skillIds: ['repo-guidelines'] });
    exactSetup.manifest.skills = [{ id: 'repo-guidelines', digest: first.version.digest }];
    const exact = await resolvePackage(exactSetup);
    expect(exact.supply.skills[0]).toMatchObject({
      integrity: { sha256: first.version.digest },
      selectionSource: 'setup',
    });
    await prepare(exact);
    expect(loadWorkspaceResourceCatalog(coreDb.dataRoot, workspaceIdForOwner(turn.owner))).toEqual(
      prior
    );
    expect((await resolvePackage()).supply.skills[0]?.integrity?.sha256).toBe(next.version.digest);
  });

  it.each(['current', 'pin'] as const)(
    'keeps admitted exact bytes and lineage after a newer %s selection',
    async (selection) => {
      if (selection === 'pin') {
        setWorkspaceSkillPin({
          dataRoot: coreDb.dataRoot,
          workspaceId: workspaceIdForOwner(turn.owner),
          entryId: 'repo-guidelines',
          digest: first.version.digest,
          expectedRevision: first.catalog.revision,
        });
        environmentPackage = await resolvePackage();
      }
      const next = advanceDefault();
      if (selection === 'pin') {
        expect((await resolvePackage()).supply.skills[0]?.integrity?.sha256).toBe(
          first.version.digest
        );
        setWorkspaceSkillPin({
          dataRoot: coreDb.dataRoot,
          workspaceId: workspaceIdForOwner(turn.owner),
          entryId: 'repo-guidelines',
          digest: next.version.digest,
          expectedRevision: next.catalog.revision,
        });
      }
      expect((await resolvePackage()).supply.skills[0]?.integrity?.sha256).toBe(
        next.version.digest
      );
      const imports = await prepare();
      const expectedFiles = [
        ['empty-file', Buffer.alloc(0), false],
        ['run.sh', SCRIPT_BODY, true],
        ['supporting.bin', SUPPORTING_BODY, false],
      ] as const;
      // The accepted #532 correction orders the complete delivery by UTF-16 path code units.
      expect(imports.slice(1)).toStrictEqual([
        {
          body: SKILL_BODY,
          byteLength: SKILL_BODY.byteLength,
          contentDigest: `sha256:${createHash('sha256').update(SKILL_BODY).digest('hex')}`,
          entryKind: 'file',
          executable: false,
          relativePath: `${launchId}/supply/inputs/repo-guidelines/SKILL.md`,
          slot: 'worker-supply',
        },
        {
          entryKind: 'directory',
          relativePath: `${launchId}/supply/inputs/repo-guidelines/empty-dir`,
          slot: 'worker-supply',
        },
        ...expectedFiles.map(([path, body, executable]) => ({
          body,
          byteLength: body.byteLength,
          contentDigest: `sha256:${createHash('sha256').update(body).digest('hex')}`,
          entryKind: 'file',
          executable,
          relativePath: `${launchId}/supply/inputs/repo-guidelines/${path}`,
          slot: 'worker-supply',
        })),
      ]);
      expect(imports.map((entry) => entry.slot)).toEqual([
        'package-config',
        'worker-supply',
        'worker-supply',
        'worker-supply',
        'worker-supply',
        'worker-supply',
      ]);
      expect(imports[0]).toMatchObject({
        entryKind: 'file',
        executable: false,
        slot: 'package-config',
      });
      const packageConfig = imports[0];
      if (packageConfig?.entryKind !== 'file') throw new Error('Expected the package-config file.');
      const importedPackage = JSON.parse(
        packageConfig.body.toString('utf8')
      ) as AgentEnvironmentPackage;
      expect(importedPackage.supply.skills).toEqual(environmentPackage.supply.skills);
      expect(importedPackage.supply.skills[0]).toMatchObject({
        inventory: first.version.inventory,
        selectionSource: selection,
        lineage: { baseDigest: null, pluginMemberKey: null, pluginVersionDigest: null },
      });
      expect(importedPackage.supply.skills[0]?.inventory).toContainEqual({
        path: 'run.sh',
        kind: 'file',
        executable: true,
        size: SCRIPT_BODY.byteLength,
        sha256: `sha256:${createHash('sha256').update(SCRIPT_BODY).digest('hex')}`,
      });
      expect(importedPackage.supply.skills[0]?.inventory).toContainEqual({
        path: 'empty-dir',
        kind: 'directory',
        executable: false,
        size: 0,
        sha256: null,
      });
    }
  );

  describe.each(['aep', 'native'] as const)('%s snapshot admission', (boundary) => {
    it.each([
      'supporting bytes',
      'missing supporting file',
      'executable mode',
      'empty directory',
      'extra file',
      'missing snapshot',
    ] as const)('refuses %s tamper at AEP resolution and native import', async (tamper) => {
      const snapshot = skillSnapshotPath(
        coreDb.dataRoot,
        workspaceIdForOwner(turn.owner),
        'repo-guidelines',
        first.version.digest
      );
      chmodSync(snapshot, 0o755);
      if (tamper === 'supporting bytes') {
        chmodSync(join(snapshot, 'supporting.bin'), 0o644);
        writeFileSync(join(snapshot, 'supporting.bin'), 'changed');
      } else if (tamper === 'missing supporting file') rmSync(join(snapshot, 'supporting.bin'));
      else if (tamper === 'executable mode') chmodSync(join(snapshot, 'run.sh'), 0o444);
      else if (tamper === 'empty directory')
        rmSync(join(snapshot, 'empty-dir'), { recursive: true });
      else if (tamper === 'extra file') writeFileSync(join(snapshot, 'extra'), 'undeclared');
      else rmSync(snapshot, { recursive: true });
      const failure =
        tamper === 'missing snapshot' ? CatalogContentUnavailableError : CatalogIntegrityError;
      if (boundary === 'aep') await expect(resolvePackage()).rejects.toThrow(failure);
      else await expect(prepare()).rejects.toBeInstanceOf(failure);
    });
  });

  it.each([
    'omitted file',
    'mode',
    'directory',
    'digest',
    'provenance',
    'version',
    'source',
    'entry',
  ] as const)(
    'refuses changed admitted %s claims against exact retained authority',
    async (claim) => {
      const candidate = structuredClone(environmentPackage);
      const skill = candidate.supply.skills[0]!;
      if (claim === 'omitted file')
        skill.inventory = skill.inventory!.filter((row) => row.path !== 'supporting.bin');
      else if (claim === 'mode')
        skill.inventory!.find((row) => row.path === 'run.sh')!.executable = false;
      else if (claim === 'directory')
        skill.inventory = skill.inventory!.filter((row) => row.path !== 'empty-dir');
      else if (claim === 'digest') skill.integrity = { sha256: `sha256:${'0'.repeat(64)}` };
      else if (claim === 'provenance') skill.lineage!.baseDigest = `sha256:${'0'.repeat(64)}`;
      else if (claim === 'version') skill.version = 'invented-version';
      else if (claim === 'source') skill.sourceRef = 'invented-source';
      else skill.id = 'unavailable-entry';
      await expect(prepare(candidate)).rejects.toThrow(
        claim === 'digest' || claim === 'entry' ? CatalogNotFoundError : CatalogIntegrityError
      );
    }
  );

  it('refuses removed entries while exact bytes remain retained', async () => {
    removeWorkspaceSkill({
      dataRoot: coreDb.dataRoot,
      workspaceId: workspaceIdForOwner(turn.owner),
      entryId: 'repo-guidelines',
      expectedRevision: first.catalog.revision,
    });
    await expect(resolvePackage()).rejects.toThrow();
    await expect(prepare()).rejects.toThrow(CatalogNotFoundError);
  });

  it.each([
    ['aep', 'removed', CatalogNotFoundError],
    ['aep', 'purged', CatalogContentUnavailableError],
    ['aep', 'missing version', CatalogNotFoundError],
    ['aep', 'inventory', CatalogIntegrityError],
    ['native', 'removed', CatalogNotFoundError],
    ['native', 'purged', CatalogContentUnavailableError],
    ['native', 'missing version', CatalogNotFoundError],
    ['native', 'inventory', CatalogIntegrityError],
  ] as const)(
    'discards %s bytes when %s changes during the actual read',
    async (boundary, change, failure) => {
      const source = join(
        skillSnapshotPath(
          coreDb.dataRoot,
          workspaceIdForOwner(turn.owner),
          'repo-guidelines',
          first.version.digest
        ),
        'SKILL.md'
      );
      let changed = false;
      const mutate = (path: unknown) => {
        if (String(path) !== source || changed) return;
        changed = true;
        const catalog = loadWorkspaceResourceCatalog(
          coreDb.dataRoot,
          workspaceIdForOwner(turn.owner)
        );
        if (change === 'removed') catalog.skills.entries[0]!.availability = 'removed';
        else if (change === 'purged') catalog.skills.versions[0]!.contentState = 'purged';
        else if (change === 'missing version') catalog.skills.versions = [];
        else catalog.skills.versions[0]!.inventory[0]!.executable = true;
        publishWorkspaceResourceCatalog({
          dataRoot: coreDb.dataRoot,
          workspaceId: workspaceIdForOwner(turn.owner),
          expectedRevision: catalog.revision,
          catalog,
        });
      };
      const originalSyncRead = fs.readFileSync;
      vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
        const bytes = originalSyncRead(path, options);
        mutate(path);
        return bytes;
      });
      const originalRead = fsPromises.readFile;
      vi.spyOn(fsPromises, 'readFile').mockImplementation(async (path, options) => {
        const bytes = await originalRead(path, options);
        mutate(path);
        return bytes;
      });
      syncBuiltinESMExports();
      if (boundary === 'aep') await expect(resolvePackage()).rejects.toThrow(failure);
      else await expect(prepare()).rejects.toThrow(failure);
      expect(changed).toBe(true);
    }
  );

  it('refuses a missing retained version without choosing the newer default', async () => {
    const next = advanceDefault();
    publishWorkspaceResourceCatalog({
      dataRoot: coreDb.dataRoot,
      workspaceId: workspaceIdForOwner(turn.owner),
      expectedRevision: next.catalog.revision,
      catalog: {
        ...next.catalog,
        skills: {
          ...next.catalog.skills,
          versions: next.catalog.skills.versions.filter(
            (version) => version.digest !== first.version.digest
          ),
        },
      },
    });
    await expect(prepare()).rejects.toThrow(CatalogNotFoundError);
  });

  it.each(['aep', 'native'] as const)(
    'checks the complete %s selection after a later Skill read revokes an earlier Skill',
    async (boundary) => {
      const second = importWorkspaceSkill({
        activate: true,
        createdAt: '2026-10-05T00:00:00.000Z',
        dataRoot: coreDb.dataRoot,
        displayName: 'Second Skill',
        expectedRevision: first.catalog.revision,
        producer: { id: userId, kind: 'user' },
        tree: [
          {
            kind: 'file',
            path: 'SKILL.md',
            contentBase64: Buffer.from(
              '---\nname: second-skill\ndescription: Second guidance.\n---\nSecond Skill.\n'
            ).toString('base64'),
          },
        ],
        workspaceId: workspaceIdForOwner(turn.owner),
      });
      const selectedSetup = createTestAgentSetup({ skillIds: ['repo-guidelines', 'second-skill'] });
      environmentPackage = await resolvePackage(selectedSetup);
      const source = join(
        skillSnapshotPath(
          coreDb.dataRoot,
          workspaceIdForOwner(turn.owner),
          'second-skill',
          second.version.digest
        ),
        'SKILL.md'
      );
      const original = fs.readFileSync;
      let changed = false;
      vi.spyOn(fs, 'readFileSync').mockImplementation((path, options) => {
        const bytes = original(path, options);
        if (String(path) === source && !changed) {
          changed = true;
          removeWorkspaceSkill({
            dataRoot: coreDb.dataRoot,
            workspaceId: workspaceIdForOwner(turn.owner),
            entryId: 'repo-guidelines',
            expectedRevision: second.catalog.revision,
          });
        }
        return bytes;
      });
      syncBuiltinESMExports();
      if (boundary === 'aep')
        await expect(resolvePackage(selectedSetup)).rejects.toThrow(CatalogNotFoundError);
      else await expect(prepare()).rejects.toThrow(CatalogNotFoundError);
      expect(changed).toBe(true);
    }
  );

  it('refuses current selection when its retained version metadata is missing', async () => {
    publishWorkspaceResourceCatalog({
      dataRoot: coreDb.dataRoot,
      workspaceId: workspaceIdForOwner(turn.owner),
      expectedRevision: first.catalog.revision,
      catalog: { ...first.catalog, skills: { ...first.catalog.skills, versions: [] } },
    });
    await expect(resolvePackage()).rejects.toThrow(CatalogNotFoundError);
  });

  it('refuses purged content even if its exact residual bytes reappear', async () => {
    const next = advanceDefault();
    const purged = await purgeWorkspaceSkillVersion({
      dataRoot: coreDb.dataRoot,
      workspaceId: workspaceIdForOwner(turn.owner),
      entryId: 'repo-guidelines',
      digest: first.version.digest,
      expectedRevision: next.catalog.revision,
      retainedReferences: [],
    });
    // An exact re-admission restores payload bytes; restore the prior purge disposition to model residual storage.
    importWorkspaceSkill({
      activate: false,
      createdAt: '2026-10-07T00:00:00.000Z',
      dataRoot: coreDb.dataRoot,
      displayName: 'Repo guidelines',
      expectedRevision: purged.revision,
      producer: { id: userId, kind: 'user' },
      tree: skillTree(),
      workspaceId: workspaceIdForOwner(turn.owner),
    });
    const restored = loadWorkspaceResourceCatalog(coreDb.dataRoot, workspaceIdForOwner(turn.owner));
    publishWorkspaceResourceCatalog({
      dataRoot: coreDb.dataRoot,
      workspaceId: workspaceIdForOwner(turn.owner),
      expectedRevision: restored.revision,
      catalog: {
        ...restored,
        skills: {
          ...restored.skills,
          versions: restored.skills.versions.map((version) =>
            version.digest === first.version.digest
              ? { ...version, contentState: 'purged' }
              : version
          ),
          pins: [{ entryId: 'repo-guidelines', digest: first.version.digest }],
        },
      },
    });
    await expect(resolvePackage()).rejects.toThrow(CatalogContentUnavailableError);
    await expect(prepare()).rejects.toThrow(CatalogContentUnavailableError);
  });

  it('refuses corrupt launch before any Sandbox backend call', async () => {
    await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
    const snapshot = skillSnapshotPath(
      coreDb.dataRoot,
      workspaceIdForOwner(turn.owner),
      'repo-guidelines',
      first.version.digest
    );
    chmodSync(snapshot, 0o755);
    rmSync(join(snapshot, 'supporting.bin'));
    const backendCall = vi.fn(() => {
      throw new Error('Unexpected Sandbox effect');
    });
    const backend: WorkerGovernanceBackend = {
      id: 'nanohost',
      submit: backendCall,
      inspect: backendCall,
      cancel: backendCall,
      release: backendCall,
      describeCapabilities: backendCall,
      validatePackage: backendCall,
      planSession: backendCall,
      prepareHarnessContinuity: backendCall,
      cleanupSession: backendCall,
      materialize: backendCall,
      prepareLaunch: backendCall,
      update: backendCall,
      collectEvidence: backendCall,
      collectProviderRefreshStatuses: backendCall,
      collectTranscript: backendCall,
      collectWorkspaceChanges: backendCall,
    };
    const executor = new WorkerGovernanceTurnExecutor({ backend, coreDb });
    await expect(
      executor.prepareLaunchForTurn(store, {
        agentSetup,
        freshLaunchId: allocateEntityId('launch'),
        requestId: null,
        turn,
        turnInput: 'Use exact retained Skill',
        workspaceCwd: null,
        workspaceRoots: [],
      })
    ).rejects.toThrow(CatalogIntegrityError);
    expect(backendCall).not.toHaveBeenCalled();
    expect(store.getTurnLineage(turn)?.launchId).toBeNull();
  });
});

describe('post-preview Skill corruption before materialization', () => {
  it('rejects a selected Skill corrupted after preview before materialization eviction or effects', async () => {
    const coreDb = await createNativeFactoryCoreDb('openkit-skill-post-preview-');
    const dataRoot = coreDb.dataRoot;
    const ownerUserId = ensureLocalUser(coreDb);
    const store = await createDemoStore({ dataRoot });
    const workspaceDb = createTestWorkspaceDb(dataRoot, DEMO_WORKSPACE_ID);
    const workspaceId = DEMO_WORKSPACE_ID;
    const threadId = DEMO_THREAD_ID;
    recordWorkspaceOwnerMembership({ coreDb, ownerUserId, workspaceId });
    let manifest = createTestAgentSetup({
      imageRef: `sha256:${'a'.repeat(64)}`,
      requiredCapabilities: ['trusted-worker-inference-relay'],
    }).manifest;
    const configuration = createInMemoryRuntimeConfigSnapshot({
      ...loadRuntimeConfig(dataRoot),
      gatewayConfig: createTestGatewayConfig(),
      providerRegistry: new ProviderRegistry([
        {
          id: 'agent-openrouter',
          displayName: 'Skill fixture',
          kind: 'local',
          models: ['openai/gpt-5.2'],
        },
      ]),
    });
    const native = await createNativeTaskAdmissionFixture(coreDb, store, {
      readRuntimeConfig: () => ({ ...configuration, agentManifests: [manifest] }),
    });
    const commands = vi.spyOn(native.runtime, 'acceptNanoHostHarnessCommand');
    const registration = vi.spyOn(native.workerControlGateway, 'registerSession');
    const launchId = testEntityId('launch', 'as_skill_pre_effect');
    let resident: ReturnType<typeof readResidentWorker>;
    let storage: ReturnType<typeof listWorkerStorageBindings> = [];
    let originalTurn: ReturnType<FsStore['getTurnById']> | undefined;
    let history: ReturnType<typeof requireAgentEnvironmentPackageSnapshot> | undefined;
    const storageScope = { workspaceId, authorizeContributor: () => true };
    try {
      for (const label of ['resident', 'corrupt', 'reuse']) {
        manifest = { ...manifest, skills: label === 'corrupt' ? [{ id: 'repo-guidelines' }] : [] };
        const attemptId = testEntityId('attempt', `skill_pre_effect_${label}`);
        const turnId = testEntityId('tu', `skill_pre_effect_${label}`);
        const entry = await createTestQueueEntry(coreDb, {
          backendId: 'nanohost',
          queueEntryId: `queue:${attemptId}`,
          requestId: testEntityId('tu', `request_skill_pre_effect_${label}`).slice(3),
          requestedAgentId: manifest.id,
          workspaceId,
          threadId,
          turnId,
          text: 'Use selected Skill',
          triggerActor: { kind: 'user', id: ownerUserId },
        });
        await publishFactoryAdmission(store, entry);
        const admission = {
          attemptId,
          launchId,
          candidateLaunchId: testEntityId('launch', `skill_pre_effect_${label}`),
        };
        if (label === 'resident') admission.candidateLaunchId = launchId;
        if (label === 'corrupt') {
          const { version } = importWorkspaceSkill({
            activate: true,
            createdAt: '2026-10-17T00:00:00.000Z',
            dataRoot,
            displayName: 'Repo guidelines',
            expectedRevision: 0,
            producer: entry.triggerActor,
            tree: [
              {
                kind: 'file',
                path: 'SKILL.md',
                contentBase64: Buffer.from(
                  '---\nname: repo-guidelines\ndescription: Repository guidance.\n---\nRead this Skill.\n'
                ).toString('base64'),
              },
            ],
            workspaceId,
          });
          const snapshot = skillSnapshotPath(
            dataRoot,
            workspaceId,
            'repo-guidelines',
            version.digest
          );
          const corruptContent = 'corrupt after preview: private-skill-content-r570';
          let previewed = false;
          let beforeEffects = native.effects.length;
          const prepare = native.executor.prepareLaunchForTurn!.bind(native.executor);
          const postPreviewCorruption = vi
            .spyOn(native.executor, 'prepareLaunchForTurn')
            .mockImplementation(async (...args) => {
              const preview = await prepare(...args);
              expect(preview.replacementRequired).toBe(true);
              expect(preview.currentResident?.id).toBe(resident!.id);
              previewed = true;
              beforeEffects = native.effects.length;
              commands.mockClear();
              registration.mockClear();
              writeFileSync(join(snapshot, 'SKILL.md'), corruptContent);
              return preview;
            });
          try {
            await expect(native.admitTurn(entry, admission)).rejects.toThrow();
          } finally {
            postPreviewCorruption.mockRestore();
          }
          expect(previewed).toBe(true);
          const failed = store.getTurnById(turnId);
          expect(failed).toMatchObject({
            status: 'failed',
            error: { code: 'worker_preparation_failed' },
          });
          expect(failed.error?.message).toMatch(/Skill|snapshot|integrity|digest|inventory/i);
          const publicFailure = JSON.stringify(failed.error);
          for (const privateValue of [dataRoot, snapshot, corruptContent])
            expect(publicFailure.includes(privateValue)).toBe(false);
          expect(native.effects.slice(beforeEffects).map((effect) => effect.kind)).toEqual([]);
          expect(commands.mock.calls.length).toBe(0);
          expect(registration.mock.calls.length).toBe(0);
          expect(native.executor.inputs).toEqual(['Use selected Skill']);
          expect(
            await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
          ).toEqual(resident);
          expect(store.getTurnLineage(failed)?.launchId).toBeNull();
          expect(await readFactoryWorkspaceBindings(coreDb, storageScope.workspaceId)).toEqual(
            storage.map((binding) => ({ ...binding, updatedAt: expect.any(String) }))
          );
          expect(store.getTurnById(originalTurn!.id)).toEqual(originalTurn);
          expect(
            requireAgentEnvironmentPackageSnapshot(workspaceDb, workspaceId, history!.snapshotId)
          ).toEqual(history);
          continue;
        }
        const admitted = await native.admitTurn(entry, admission);
        try {
          await admitted.complete();
          expect(store.getTurnById(turnId).status).toBe('completed');
          expect(originalLaunch(coreDb, entry).launchId).toBe(launchId);
          if (label === 'resident') {
            resident = await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry]);
            originalTurn = structuredClone(store.getTurnById(turnId));
            history = requireAgentEnvironmentPackageSnapshot(
              workspaceDb,
              workspaceId,
              admitted.pkg.snapshotId
            );
            expect(resident).toMatchObject({
              id: launchId,
              occupiedTurnId: null,
              nativeHandleDigest: expect.any(String),
              retainedStorage: expect.any(Object),
            });
            storage = await readFactoryWorkspaceBindings(coreDb, storageScope.workspaceId);
            expect(storage.length).toBeGreaterThan(0);
          } else {
            expect(
              await requireNanoHostSnapshot(coreDb, 'nanohost.resident-worker', [entry])
            ).toMatchObject({
              occupiedTurnId: null,
              id: resident!.id,
            });
            expect(
              commands.mock.calls.filter(([command]) => command.operation === 'session.open').length
            ).toBe(0);
          }
        } finally {
          await admitted.cleanup();
        }
      }
    } finally {
      commands.mockRestore();
      registration.mockRestore();
      await native.restore();
      closeTestCoreDb(workspaceDb);
      await shutdownControlStoreWorkerClient();
      closeTestCoreDb(coreDb);
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
