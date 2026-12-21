// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  GetAgentEnvironmentPackageSnapshotResponseSchema,
  ListAgentEnvironmentPackageSnapshotsResponseSchema,
} from '@openkit/app-api-schemas';
import {
  type AgentEnvironmentPackage,
  AgentEnvironmentPackageSchema,
} from '@openkit/config-schema';
import { describe, expect, it, vi } from 'vitest';
import { publishedErrorMessage } from '../api-errors.js';
import { workerInputWithKnowledgeOverview } from '../context/worker-overview-input.js';
import { OperationError } from '../operation-error.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { openWorkspaceDb, type WorkspaceDb } from '../storage/db.js';
import { applyScopedMigrations } from '../storage/migrate.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import {
  importAgentEnvironmentPackageSnapshots,
  importAgentEnvironmentPackageSnapshotsAsync,
  listExportableAgentEnvironmentPackageSnapshots,
  readAgentEnvironmentPackageSnapshotInventoryAsync,
  recordAgentEnvironmentPackageSnapshot,
  recordAgentEnvironmentPackageSnapshotAsync,
  requireAgentEnvironmentPackageSnapshot,
  snapshotDigest,
} from './aep-snapshot-ledger.js';
import { createEnvironmentOperationImplementations } from './environment-operation-implementations.js';
import { mcpToolArgumentsContentDigest } from './mcp-tool-schema-snapshots.js';
import {
  answerPendingRequest,
  claimOrRefuseGrant,
  finishPendingExecution,
  freezeReadyOutcomes,
  frozenPendingOutcomeInput,
  raisePendingRequest,
  readPendingRequest,
  releaseFrozenOutcomes,
} from './pending-requests.js';

// Model case-folded path resolution while preserving real directory spelling and record bytes.
const caseFoldedSnapshotPaths = vi.hoisted(() => new Map<string, string>());
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: ((path, options) =>
      actual.lstatSync(
        caseFoldedSnapshotPaths.get(String(path)) ?? path,
        options
      )) as typeof actual.lstatSync,
    readFileSync: ((path, options) =>
      actual.readFileSync(
        caseFoldedSnapshotPaths.get(String(path)) ?? path,
        options
      )) as typeof actual.readFileSync,
  };
});

/**
 * Creates one migrated workspace database for AEP snapshot ledger tests.
 *
 * @returns Open workspace database.
 */
function createWorkspaceDb() {
  const workspaceDb = openWorkspaceDb(
    mkdtempSync(join(tmpdir(), 'openkit-aep-snapshot-ledger-')),
    'ws_00000000-0000-73c3-900f-8d310e4ba201'
  );
  applyScopedMigrations(workspaceDb);
  return workspaceDb;
}

/**
 * Creates the safe redacted AEP fixture shared by ledger tests.
 *
 * @param turnInput Native per-Turn input embedded in the package extension.
 * @returns Parsed AEP without secret or host-path material.
 */
async function createEnvironmentPackage(turnInput = 'Run tests'): Promise<AgentEnvironmentPackage> {
  return AgentEnvironmentPackageSchema.parse(
    await resolveAgentEnvironmentPackage({
      captureCoverage: { scope: 'server', value: 'off' },
      agent: {
        id: 'agent_codex_host',
        name: 'Codex Agent',
        kind: 'coder',
        status: 'enabled',
        modelId: null,
        skillIds: [],
        profiles: [
          {
            id: 'default',
            displayName: 'Default',
            instructionsRef: null,
            modelId: null,
            skillIds: [],
            capabilityIds: [],
          },
        ],
        defaultProfileId: 'default',
        capabilities: [],
        sandboxSummary: null,
        config: {
          adapterType: 'codex',
          command: null,
          baseUrl: null,
          workspaceRoot: '/workspace',
          environment: {},
          capabilities: [],
        },
      },
      agentSetup: createTestAgentSetup(),
      launchId: 'launch_00000000-0000-7b98-8803-ea4242ad797b',
      triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      backend: {
        kind: 'openshell',
      },
      requestId: 'req_1',
      turn: {
        id: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
        owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201' },
        threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
        items: [],
        status: 'running',
        error: null,
        configVersion: null,
        startedAt: '2026-07-06T00:00:00.000Z',
        completedAt: null,
        durationMs: null,
        triggerActor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      },
      turnInput,
      workspaceCwd: '/workspace',
      workspaceRoots: [],
    })
  );
}

/**
 * Resolves the canonical AEP snapshot path from workspace database ownership metadata.
 *
 * @param workspaceDb Workspace database that owns the snapshot.
 * @param environmentPackage AEP whose session and snapshot ids name the file.
 * @returns Absolute canonical snapshot path.
 */
function snapshotPath(
  workspaceDb: WorkspaceDb,
  environmentPackage: AgentEnvironmentPackage
): string {
  return join(
    workspaceDb.dataRoot,
    'workspaces',
    workspaceDb.workspaceId,
    'runtime',
    'launches',
    environmentPackage.scope.launchId,
    'aep-snapshots',
    `${environmentPackage.snapshotId}.json`
  );
}

describe('AEP snapshot ledger', () => {
  it('refuses missing or unknown outer versions before decoding the embedded AEP or replaying', async () => {
    const db = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage,
        createdAt: '2026-07-06T00:00:01.000Z',
      });
      const path = snapshotPath(db, environmentPackage);
      const markerRefusal = expect.objectContaining({
        message: 'The retained record could not be read.',
        cause: expect.objectContaining({
          name: 'TypeError',
          message: 'Unsupported retained record format.',
        }),
      });
      for (const marker of [{}, { schemaVersion: 2 }]) {
        const invalid = JSON.stringify({ ...marker, snapshot: 'invalid' });
        writeFileSync(path, invalid);
        expect(() =>
          requireAgentEnvironmentPackageSnapshot(db, db.workspaceId, environmentPackage.snapshotId)
        ).toThrowError(markerRefusal);
        expect(() =>
          recordAgentEnvironmentPackageSnapshot(db, {
            environmentPackage,
            createdAt: '2026-07-06T00:00:01.000Z',
          })
        ).toThrowError(markerRefusal);
        expect(readFileSync(path, 'utf8')).toBe(invalid);
      }
    } finally {
      db.sqlite.close();
      rmSync(db.dataRoot, { recursive: true, force: true });
    }
  });

  it('pins the v0.2.0 retained Knowledge overview pointer digest through the AEP snapshot', async () => {
    const input = 'Run tests';
    const launchId = 'launch_00000000-0000-7b98-8803-ea4242ad797b';
    const turnInput = workerInputWithKnowledgeOverview(input, launchId);
    const db = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage(turnInput);
    try {
      expect(environmentPackage.scope.launchId).toBe(launchId);
      const record = await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage,
        createdAt: '2026-07-06T00:00:01.000Z',
      });
      const retained = requireAgentEnvironmentPackageSnapshot(
        db,
        db.workspaceId,
        record.snapshotId
      );
      expect(retained.snapshot.extensions.openkit.turnInput).toBe(turnInput);
      const digest = `sha256:${createHash('sha256').update(turnInput).digest('hex')}`;
      // Never re-record this v0.2.0 retained-format digest to clear a red test.
      expect(digest).toBe(
        'sha256:49e5a4e157f1d27a74cada566a5563ce6811b783fc3c1d23a53b434d9925259c'
      );
    } finally {
      db.sqlite.close();
      rmSync(db.dataRoot, { recursive: true, force: true });
    }
  });

  it('reads only the exact snapshot across many sessions and leaves export validation intact', async () => {
    const db = createWorkspaceDb();
    const named = await createEnvironmentPackage();
    // Imported records may have opaque ids; a suffix is not an AgentSession locator.
    named.snapshotId = 'opaque-snapshot';
    try {
      const expected = await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage: named,
        createdAt: '2026-07-06T00:00:01.000Z',
      });
      for (let index = 0; index < 64; index += 1) {
        const other = structuredClone(named);
        other.scope.launchId = testEntityId('launch', `as_other_${index}`);
        other.snapshotId = `other_snapshot_${index}`;
        await recordAgentEnvironmentPackageSnapshot(db, {
          environmentPackage: other,
          createdAt: '2026-07-06T00:00:01.000Z',
        });
        if (index === 63) writeFileSync(snapshotPath(db, other), '{malformed');
      }
      expect(
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          named.snapshotId
        )
      ).toEqual(expected);
      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'missing'
        )
      ).toThrow('Agent environment package snapshot not found: missing');
      expect(() =>
        listExportableAgentEnvironmentPackageSnapshots(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      ).toThrow('The retained record could not be read.');
      writeFileSync(snapshotPath(db, named), '{malformed');
      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          named.snapshotId
        )
      ).toThrow('The retained record could not be read.');
    } finally {
      db.sqlite.close();
    }
  });

  it.each(['same-named-directory', 'unsafe-empty-session'] as const)(
    'ignores an unrelated %s when selecting the exact regular record',
    async (fixture) => {
      const db = createWorkspaceDb();
      const named = await createEnvironmentPackage();
      try {
        const expected = await recordAgentEnvironmentPackageSnapshot(db, {
          environmentPackage: named,
          createdAt: '2026-07-06T00:00:01.000Z',
        });
        const otherRoot = join(
          dirname(dirname(snapshotPath(db, named))),
          '..',
          fixture === 'unsafe-empty-session'
            ? 'launch_00000000-0000-71da-995d-2a1aa4a33448\\session'
            : 'launch_00000000-0000-7436-9246-ac6dd3ca3fe4',
          'aep-snapshots'
        );
        mkdirSync(
          fixture === 'same-named-directory'
            ? join(otherRoot, `${named.snapshotId}.json`)
            : otherRoot,
          { recursive: true }
        );
        expect(
          requireAgentEnvironmentPackageSnapshot(
            db,
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            named.snapshotId
          )
        ).toEqual(expected);
        expect(
          listExportableAgentEnvironmentPackageSnapshots(
            db,
            'ws_00000000-0000-73c3-900f-8d310e4ba201'
          )
        ).toEqual([expected]);
      } finally {
        db.sqlite.close();
      }
    }
  );

  it('keeps distinct case-variant ids under case-insensitive path resolution', async () => {
    const db = createWorkspaceDb();
    try {
      const upper = await createEnvironmentPackage();
      upper.snapshotId = 'Named';
      upper.scope.launchId = 'launch_00000000-0000-700c-ad9c-2f2b80087807';
      const lower = structuredClone(upper);
      lower.snapshotId = 'named';
      lower.scope.launchId = 'launch_00000000-0000-7b98-8803-ea4242ad797b';
      const expected = [];
      for (const environmentPackage of [upper, lower]) {
        expected.push(
          await recordAgentEnvironmentPackageSnapshot(db, {
            environmentPackage,
            createdAt: '2026-07-06T00:00:01.000Z',
          })
        );
      }
      const upperPath = snapshotPath(db, upper);
      const lowerPath = snapshotPath(db, lower);
      const lowerAlias = join(dirname(upperPath), 'named.json');
      const upperAlias = join(dirname(lowerPath), 'Named.json');
      caseFoldedSnapshotPaths.set(lowerAlias, upperPath);
      caseFoldedSnapshotPaths.set(upperAlias, lowerPath);
      // Both alternate spellings resolve to real files, while readdir retains their actual names.
      expect(lstatSync(lowerAlias).ino).toBe(lstatSync(upperPath).ino);
      expect(lstatSync(upperAlias).ino).toBe(lstatSync(lowerPath).ino);
      const listed = listExportableAgentEnvironmentPackageSnapshots(
        db,
        'ws_00000000-0000-73c3-900f-8d310e4ba201'
      );
      expect(listed).toEqual(expect.arrayContaining(expected));
      expect(listed).toHaveLength(2);
      expect(
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'Named'
        )
      ).toEqual(expected[0]);
      expect(
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'named'
        )
      ).toEqual(expected[1]);
    } finally {
      caseFoldedSnapshotPaths.clear();
      db.sqlite.close();
    }
  });

  it('reports a missing exact case variant under case-insensitive path resolution', async () => {
    const db = createWorkspaceDb();
    try {
      const named = await createEnvironmentPackage();
      named.snapshotId = 'named';
      const expected = await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage: named,
        createdAt: '2026-07-06T00:00:01.000Z',
      });
      const path = snapshotPath(db, named);
      const alias = join(dirname(path), 'Named.json');
      caseFoldedSnapshotPaths.set(alias, path);
      expect(lstatSync(alias).ino).toBe(lstatSync(path).ino);
      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'Named'
        )
      ).toThrow('Agent environment package snapshot not found: Named');
      expect(
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          'named'
        )
      ).toEqual(expected);
      expect(
        listExportableAgentEnvironmentPackageSnapshots(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      ).toEqual([expected]);
    } finally {
      caseFoldedSnapshotPaths.clear();
      db.sqlite.close();
    }
  });

  it('refuses the exact id in two sessions before accepting either record', async () => {
    const db = createWorkspaceDb();
    const named = await createEnvironmentPackage();
    try {
      for (const sessionId of [
        'launch_00000000-0000-7b98-8803-ea4242ad797b',
        'launch_00000000-0000-790a-b857-e646f4bf0020',
      ]) {
        named.scope.launchId = sessionId;
        await recordAgentEnvironmentPackageSnapshot(db, {
          environmentPackage: named,
          createdAt: '2026-07-06T00:00:01.000Z',
        });
      }
      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          named.snapshotId
        )
      ).toThrow(`Duplicate agent environment package snapshot: ${named.snapshotId}`);
    } finally {
      db.sqlite.close();
    }
  });

  it.each(['outcome', 'user-message'] as const)(
    'preserves ordinary %s input through storage and public projections',
    async (kind) => {
      const db = createWorkspaceDb();
      const environmentPackage = await createEnvironmentPackage();
      const literal = ['g', 'hp_public-test-fixture'].join('');
      const input =
        kind === 'outcome'
          ? JSON.stringify({
              triggerInput: 'Deliver frozen result',
              pendingOutcomes: [
                {
                  request: {
                    call: {
                      toolName: 'push_files',
                      arguments: {
                        files: [{ content: `expect(value).toBe("${literal}");\n`.repeat(3000) }],
                      },
                    },
                  },
                  result: { content: [{ type: 'text', text: 'Published fixture' }] },
                },
              ],
            })
          : `Explain this public test literal: ${literal}`;
      environmentPackage.extensions.openkit = { turnInput: input, publicNote: literal };
      try {
        const record = await recordAgentEnvironmentPackageSnapshot(db, {
          environmentPackage,
          createdAt: '2026-07-06T00:00:01.000Z',
        });
        const path = snapshotPath(db, environmentPackage);
        const stored = JSON.parse(readFileSync(path, 'utf8'));
        expect(stored.snapshot.extensions.openkit.turnInput).toBe(input);
        expect(snapshotDigest(stored.snapshot)).toBe(record.contentDigest);
        const { dataRoot, workspaceId } = db;
        db.sqlite.close();
        const reopened = openWorkspaceDb(dataRoot, workspaceId);
        try {
          const read = requireAgentEnvironmentPackageSnapshot(
            reopened,
            workspaceId,
            environmentPackage.snapshotId
          );
          expect(read.snapshot.extensions.openkit).toEqual({
            turnInput: input,
            publicNote: literal,
          });
          const operations = createEnvironmentOperationImplementations({
            repositoryWorkspaceDb: () => openWorkspaceDb(dataRoot, workspaceId),
          });
          const publicRead = GetAgentEnvironmentPackageSnapshotResponseSchema.parse(
            JSON.parse(
              JSON.stringify(
                operations['environment.snapshot-read']({
                  workspaceId,
                  snapshotId: environmentPackage.snapshotId,
                })
              )
            )
          );
          const publicList = ListAgentEnvironmentPackageSnapshotsResponseSchema.parse(
            operations['environment.snapshot-list']({ workspaceId })
          );
          for (const projected of [publicRead, publicList.items[0]!]) {
            expect(projected.snapshot.extensions.openkit).toEqual({
              turnInput: input,
              publicNote: literal,
            });
            expect(projected.contentDigest).toBe(record.contentDigest);
            expect(snapshotDigest(projected.snapshot)).toBe(record.contentDigest);
          }
        } finally {
          reopened.sqlite.close();
        }
      } finally {
        if (db.sqlite.open) db.sqlite.close();
      }
    }
  );

  it('carries a large frozen captured call, answers and result exactly through AEP preparation', async () => {
    const db = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    const now = '2026-07-06T00:00:01.000Z';
    const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
    const content = ['public fixture g', 'hp_public-test-fixture "\\🙂'].join('').repeat(3000);
    const args = {
      owner: 'fixture',
      repo: 'fixture',
      files: [{ path: 'fixture.test.ts', content }],
    };
    const result = {
      content: [{ type: 'text', text: 'Published fixture without truncation' }],
      isError: false,
    };
    const trigger = ['Independent trigger g', 'hp_public-test-fixture'].join('');
    try {
      const common = {
        workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
        threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
        raisingTurnId: 'tu_00000000-0000-7dd9-97cc-dcdaac49dbd1',
        requesterKind: 'worker' as const,
        agentId: 'agent_codex_host',
        responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
        now,
      };
      raisePendingRequest(db.sqlite, {
        ...common,
        requestId: 'ap_large',
        requestItemId: 'it_00000000-0000-7977-9f8c-a83187614544',
        kind: 'approval',
        approval: {
          kind: 'permission',
          title: 'Publish fixture',
          description: 'One exact captured call',
        },
        call: {
          serverId: 'github',
          catalogRevision: 'sha256:fixture',
          schemaSnapshotId: 'schema_fixture',
          toolName: 'push_files',
          canonicalArgumentsJson: JSON.stringify(args),
          argumentsDigest: mcpToolArgumentsContentDigest(args),
          packageDigest: null,
          policyDecisionId: null,
          authorizationContext: {
            threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
            turnId: 'tu_00000000-0000-7dd9-97cc-dcdaac49dbd1',
            launchId: null,
            agentId: 'agent_codex_host',
            responsibleUserId: 'usr_00000000-0000-7000-8000-000000000001',
            packageDigest: null,
            policyDecisionId: null,
          },
        },
      });
      expect(
        claimOrRefuseGrant(db.sqlite, 'ap_large', actor, now, () => ({ outcome: 'claim' })).applied
      ).toBe('claimed');
      expect(
        finishPendingExecution(
          db.sqlite,
          'ap_large',
          'approved-executed',
          'fixture-result',
          result,
          now
        )
      ).not.toBeNull();
      const questions = [
        {
          id: 'q',
          header: 'Question',
          question: ['Keep g', 'hp_public-test-fixture exactly?'].join(''),
          options: [],
        },
      ];
      const answers = { q: [['Yes g', 'hp_public-test-fixture'].join('')] };
      raisePendingRequest(db.sqlite, {
        ...common,
        requestId: 'uq_large',
        requestItemId: 'it_00000000-0000-7785-9e83-eccc979ce4f1',
        kind: 'user-input',
        questions,
      });
      answerPendingRequest(db.sqlite, 'uq_large', actor, answers, now);
      const freeze = (turnId: string) =>
        freezeReadyOutcomes(db.sqlite, {
          workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
          turnId,
          executor: 'worker',
          agentId: 'agent_codex_host',
          cause: 'carried',
          now,
        });
      expect(freeze('tu_00000000-0000-7b5c-9add-c4bfc5a04575')).toHaveLength(2);
      const input = frozenPendingOutcomeInput(
        db.sqlite,
        'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
        trigger
      );
      expect(input.length).toBeGreaterThan(90000);
      const decoded = JSON.parse(input);
      expect(decoded.triggerInput).toBe(trigger);
      expect(decoded.pendingOutcomes[0]).toMatchObject({
        requestId: 'ap_large',
        requestItemId: 'it_00000000-0000-7977-9f8c-a83187614544',
        publicationTurnId: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
        request: { call: { serverId: 'github', toolName: 'push_files', arguments: args } },
        resolution: 'granted',
        disposition: 'approved-executed',
        reason: 'fixture-result',
        result,
      });
      expect(decoded.pendingOutcomes[1]).toMatchObject({ request: { questions }, answers });
      environmentPackage.extensions.openkit = { turnInput: input };
      const record = await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage,
        createdAt: now,
      });
      expect(record.snapshot.extensions.openkit).toEqual({ turnInput: input });
      expect(
        requireAgentEnvironmentPackageSnapshot(
          db,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          record.snapshotId
        ).snapshot.extensions.openkit
      ).toEqual({ turnInput: input });
      const { dataRoot, workspaceId } = db;
      db.sqlite.close();
      const reopened = openWorkspaceDb(dataRoot, workspaceId);
      try {
        expect(
          frozenPendingOutcomeInput(
            reopened.sqlite,
            'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
            trigger
          )
        ).toBe(input);
        releaseFrozenOutcomes(reopened.sqlite, 'tu_00000000-0000-7b5c-9add-c4bfc5a04575', now);
        expect(
          freezeReadyOutcomes(reopened.sqlite, {
            workspaceId,
            threadId: 'th_00000000-0000-7267-800d-a65e1b6a22d7',
            turnId: 'tu_00000000-0000-78e5-8562-2111aeb2e72e',
            executor: 'worker',
            agentId: 'agent_codex_host',
            cause: 'carried',
            now,
          })
        ).toHaveLength(2);
        expect(
          JSON.parse(
            frozenPendingOutcomeInput(
              reopened.sqlite,
              'tu_00000000-0000-78e5-8562-2111aeb2e72e',
              trigger
            )
          )
        ).toEqual(decoded);
        expect(readPendingRequest(reopened.sqlite, 'ap_large')?.publicationTurnId).toBe(
          'tu_00000000-0000-7b5c-9add-c4bfc5a04575'
        );
      } finally {
        reopened.sqlite.close();
      }
    } finally {
      if (db.sqlite.open) db.sqlite.close();
    }
  });

  it.each(['credential-field', 'native-environment'] as const)(
    'rejects forbidden %s during preparation without writing',
    async (variant) => {
      const db = createWorkspaceDb();
      const environmentPackage = await createEnvironmentPackage();
      if (variant === 'credential-field')
        environmentPackage.extensions.fixture = { password: 'synthetic-value' };
      else
        environmentPackage.runtime.environment = {
          imageDigest: 'invalid-native-digest',
          defaultsDigest: 'invalid-native-digest',
          values: {},
        };
      try {
        expect(() =>
          recordAgentEnvironmentPackageSnapshot(db, {
            environmentPackage,
            createdAt: '2026-07-06T00:00:01.000Z',
          })
        ).toThrow('The agent environment snapshot could not be prepared.');
        expect(existsSync(snapshotPath(db, environmentPackage))).toBe(false);
      } finally {
        db.sqlite.close();
      }
    }
  );

  it('preserves public snapshot read refusal code and fixed text for corrupt retained JSON', async () => {
    const db = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    const operations = createEnvironmentOperationImplementations({
      repositoryWorkspaceDb: () =>
        openWorkspaceDb(db.dataRoot, 'ws_00000000-0000-73c3-900f-8d310e4ba201'),
    });
    try {
      await recordAgentEnvironmentPackageSnapshot(db, {
        environmentPackage,
        createdAt: '2026-07-06T00:00:01.000Z',
      });
      writeFileSync(snapshotPath(db, environmentPackage), 'ROW_SECRET_X9');
      for (const read of [
        () =>
          operations['environment.snapshot-read']({
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
            snapshotId: environmentPackage.snapshotId,
          }),
        () =>
          operations['environment.snapshot-list']({
            workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
          }),
      ]) {
        try {
          read();
          throw new Error('Expected corrupt retained read refusal.');
        } catch (error) {
          expect(error).toBeInstanceOf(OperationError);
          expect(error).toMatchObject({
            code: 'not_found',
            status: 404,
            message: 'The retained record could not be read.',
          });
          expect(JSON.stringify(error)).not.toContain('ROW_SECRET_X9');
        }
      }
    } finally {
      db.sqlite.close();
    }
  });

  it.each(['construction', 'record-validation'] as const)(
    'publishes truthful fixed %s and retained-read messages through nested causes and aggregates',
    async (phase) => {
      const db = createWorkspaceDb();
      const environmentPackage = await createEnvironmentPackage();
      const marker = 'ROW_SECRET_X9';
      const caught = async (operation: () => unknown): Promise<Error> => {
        try {
          await operation();
        } catch (error) {
          return error as Error;
        }
        throw new Error('Expected failure');
      };
      try {
        const invalid = { ...environmentPackage, schemaVersion: marker } as never;
        const preparation = await caught(
          async () =>
            await recordAgentEnvironmentPackageSnapshot(db, {
              environmentPackage: phase === 'construction' ? invalid : environmentPackage,
              createdAt: phase === 'record-validation' ? '' : '2026-07-06T00:00:01.000Z',
            })
        );
        expect(preparation.constructor.name).toBe('AgentEnvironmentSnapshotPreparationError');
        expect(preparation.cause).toBeInstanceOf(Error);
        expect(existsSync(snapshotPath(db, environmentPackage))).toBe(false);
        await recordAgentEnvironmentPackageSnapshot(db, {
          environmentPackage,
          createdAt: '2026-07-06T00:00:01.000Z',
        });
        const path = snapshotPath(db, environmentPackage);
        writeFileSync(path, marker);
        const read = await caught(() =>
          requireAgentEnvironmentPackageSnapshot(
            db,
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            environmentPackage.snapshotId
          )
        );
        for (const [error, message] of [
          [preparation, 'The agent environment snapshot could not be prepared.'],
          [read, 'The retained record could not be read.'],
        ] as const) {
          for (const wrapped of [
            error,
            new Error(marker, { cause: error }),
            new AggregateError(
              [new SyntaxError(marker), new Error(marker, { cause: error })],
              marker
            ),
            new AggregateError([error, new SyntaxError(marker)], marker),
          ]) {
            expect(publishedErrorMessage(wrapped)).toBe(message);
            expect(publishedErrorMessage(wrapped)).not.toContain(marker);
          }
        }
        expect(readFileSync(path, 'utf8')).toBe(marker);
      } finally {
        db.sqlite.close();
      }
    }
  );

  it('persists and reloads the redacted record from its canonical session path', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    const path = snapshotPath(workspaceDb, environmentPackage);
    const record = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
      createdAt: '2026-07-06T00:00:01.000Z',
      environmentPackage,
    });

    expect.soft(existsSync(path)).toBe(true);
    expect
      .soft(existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null)
      .toEqual({ ...record, schemaVersion: 1 });
    expect(record).toMatchObject({
      snapshotId: environmentPackage.snapshotId,
      workspaceId: 'ws_00000000-0000-73c3-900f-8d310e4ba201',
      turnId: 'tu_00000000-0000-7b5c-9add-c4bfc5a04575',
      launchId: 'launch_00000000-0000-7b98-8803-ea4242ad797b',
      agentId: 'agent_codex_host',
      packageId: environmentPackage.packageId,
    });
    expect(record.contentDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(record.snapshot)).not.toContain('sk-');

    const { dataRoot, workspaceId } = workspaceDb;
    workspaceDb.sqlite.close();
    const reopened = openWorkspaceDb(dataRoot, workspaceId);
    applyScopedMigrations(reopened);

    try {
      expect(
        requireAgentEnvironmentPackageSnapshot(
          reopened,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          environmentPackage.snapshotId
        )
      ).toEqual(record);
      expect(
        listExportableAgentEnvironmentPackageSnapshots(
          reopened,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      ).toEqual([record]);
    } finally {
      reopened.sqlite.close();
    }
  });

  it('keeps current-writer stored and parsed snapshot digests identical', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      const record = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const stored = JSON.parse(
        readFileSync(snapshotPath(workspaceDb, environmentPackage), 'utf8')
      );
      const parsed = AgentEnvironmentPackageSchema.parse(stored.snapshot);
      const storedDigest = createHash('sha256')
        .update(JSON.stringify(stored.snapshot))
        .digest('hex');
      const parsedDigest = createHash('sha256').update(JSON.stringify(parsed)).digest('hex');

      expect(storedDigest).toBe(record.contentDigest);
      expect(parsedDigest).toBe(storedDigest);
      expect(JSON.stringify(parsed)).toBe(JSON.stringify(stored.snapshot));
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('validates retained snapshot identity before stripping an ignored transcript field', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const path = snapshotPath(workspaceDb, environmentPackage);
      const retained = JSON.parse(readFileSync(path, 'utf8'));
      retained.snapshot.control.transcript.artifactsPath = '/openkit/session/artifacts.jsonl';
      retained.contentDigest = createHash('sha256')
        .update(JSON.stringify(retained.snapshot))
        .digest('hex');
      const originalBytes = `${JSON.stringify(retained, null, 2)}\n`;
      writeFileSync(path, originalBytes);

      const read = requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        environmentPackage.snapshotId
      );

      expect(read.contentDigest).toBe(retained.contentDigest);
      expect(read.retainedSnapshot).toEqual(retained.snapshot);
      expect(snapshotDigest(read.retainedSnapshot)).toBe(retained.contentDigest);
      expect(JSON.parse(JSON.stringify(read))).not.toHaveProperty('retainedSnapshot');
      expect(
        listExportableAgentEnvironmentPackageSnapshots(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )[0]!.snapshot
      ).toEqual(read.snapshot);
      expect(read.snapshot.control.transcript).not.toHaveProperty('artifactsPath');
      expect(read.snapshot.control.transcript.itemsPath).toBe(
        environmentPackage.control.transcript.itemsPath
      );
      expect(readFileSync(path, 'utf8')).toBe(originalBytes);
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('rewrites and reopens a valid extended snapshot without invalidating its retained digest', async () => {
    const source = createWorkspaceDb();
    const target = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      await recordAgentEnvironmentPackageSnapshot(source, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const retained = JSON.parse(readFileSync(snapshotPath(source, environmentPackage), 'utf8'));
      retained.snapshot.control.transcript.retiredDescription = 'inert';
      retained.contentDigest = snapshotDigest(retained.snapshot);
      writeFileSync(snapshotPath(source, environmentPackage), JSON.stringify(retained));
      const read = requireAgentEnvironmentPackageSnapshot(
        source,
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        environmentPackage.snapshotId
      );
      expect(read.snapshot.control.transcript).not.toHaveProperty('retiredDescription');
      importAgentEnvironmentPackageSnapshots(target, [read]);
      const written = JSON.parse(readFileSync(snapshotPath(target, environmentPackage), 'utf8'));
      expect(snapshotDigest(written.snapshot)).toBe(written.contentDigest);
      expect(written.snapshot).toEqual(retained.snapshot);
      const { dataRoot, workspaceId } = target;
      target.sqlite.close();
      const reopened = openWorkspaceDb(dataRoot, workspaceId);
      try {
        const reread = requireAgentEnvironmentPackageSnapshot(
          reopened,
          workspaceId,
          environmentPackage.snapshotId
        );
        expect(reread.contentDigest).toBe(retained.contentDigest);
        expect(reread.snapshot).toEqual(read.snapshot);
      } finally {
        reopened.sqlite.close();
      }
    } finally {
      source.sqlite.close();
      if (target.sqlite.open) target.sqlite.close();
    }
  });

  it.each([
    ['password', 'synthetic-review-password'],
    ['backendSessionId', 'synthetic-private-handle'],
    ['annotation', '/Users/synthetic/private-location'],
  ])(
    'refuses digest-valid unsafe original %s before read, publication or export',
    async (key, value) => {
      const source = createWorkspaceDb();
      const target = createWorkspaceDb();
      const environmentPackage = await createEnvironmentPackage();
      try {
        await recordAgentEnvironmentPackageSnapshot(source, {
          createdAt: '2026-07-06T00:00:01.000Z',
          environmentPackage,
        });
        const path = snapshotPath(source, environmentPackage);
        const retained = JSON.parse(readFileSync(path, 'utf8'));
        retained.snapshot.scope[key] = value;
        retained.contentDigest = snapshotDigest(retained.snapshot);
        const unsafeBytes = JSON.stringify(retained);
        writeFileSync(path, unsafeBytes);
        expect(() =>
          requireAgentEnvironmentPackageSnapshot(
            source,
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            environmentPackage.snapshotId
          )
        ).toThrow();
        expect(() => importAgentEnvironmentPackageSnapshots(target, [retained])).toThrow();
        expect(existsSync(snapshotPath(target, environmentPackage))).toBe(false);
        expect(() =>
          listExportableAgentEnvironmentPackageSnapshots(
            source,
            'ws_00000000-0000-73c3-900f-8d310e4ba201'
          )
        ).toThrow();
        expect(readFileSync(path, 'utf8')).toBe(unsafeBytes);
        expect(snapshotDigest(JSON.parse(readFileSync(path, 'utf8')).snapshot)).toBe(
          retained.contentDigest
        );
      } finally {
        source.sqlite.close();
        target.sqlite.close();
      }
    }
  );

  it.each([
    ['root', 'password', 'synthetic-review-password'],
    ['root', 'annotation', '/Users/synthetic/private-location'],
    ['root', 'annotation', 'runtime://synthetic/private-ref'],
    ['runtime', 'password', 'synthetic-review-password'],
    ['runtime', 'annotation', '/Users/synthetic/private-location'],
    ['runtime', 'annotation', 'runtime://synthetic/private-ref'],
  ])('refuses digest-valid dotted %s key with unsafe %s value %s', async (location, key, value) => {
    const source = createWorkspaceDb();
    const target = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      await recordAgentEnvironmentPackageSnapshot(source, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const path = snapshotPath(source, environmentPackage);
      const retained = JSON.parse(readFileSync(path, 'utf8'));
      if (location === 'root') retained.snapshot['runtime.environment.values'] = { [key!]: value };
      else retained.snapshot.runtime['environment.values'] = { [key!]: value };
      retained.contentDigest = snapshotDigest(retained.snapshot);
      const unsafeBytes = JSON.stringify(retained);
      writeFileSync(path, unsafeBytes);
      expect(snapshotDigest(retained.snapshot)).toBe(retained.contentDigest);
      expect
        .soft(() =>
          requireAgentEnvironmentPackageSnapshot(
            source,
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            environmentPackage.snapshotId
          )
        )
        .toThrow();
      expect.soft(() => importAgentEnvironmentPackageSnapshots(target, [retained])).toThrow();
      expect.soft(existsSync(snapshotPath(target, environmentPackage))).toBe(false);
      expect
        .soft(() =>
          listExportableAgentEnvironmentPackageSnapshots(
            source,
            'ws_00000000-0000-73c3-900f-8d310e4ba201'
          )
        )
        .toThrow();
      expect(readFileSync(path, 'utf8')).toBe(unsafeBytes);
      expect(snapshotDigest(JSON.parse(readFileSync(path, 'utf8')).snapshot)).toBe(
        retained.contentDigest
      );
    } finally {
      source.sqlite.close();
      target.sqlite.close();
    }
  });

  it('preserves public native-environment literals through original safety checks and publication', async () => {
    const source = createWorkspaceDb();
    const target = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    environmentPackage.runtime.environment = {
      imageDigest: `sha256:${'a'.repeat(64)}`,
      defaultsDigest: `sha256:${'b'.repeat(64)}`,
      values: {
        token: 'public literal',
        PATH: '/Users/public/tools',
        VENDOR: 'runtime://public/literal',
      },
    };
    try {
      const record = await recordAgentEnvironmentPackageSnapshot(source, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      importAgentEnvironmentPackageSnapshots(target, [record]);
      expect(
        listExportableAgentEnvironmentPackageSnapshots(
          target,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )[0]!.snapshot.runtime.environment
      ).toEqual(environmentPackage.runtime.environment);
      expect(
        snapshotDigest(
          JSON.parse(readFileSync(snapshotPath(target, environmentPackage), 'utf8')).snapshot
        )
      ).toBe(record.contentDigest);
    } finally {
      source.sqlite.close();
      target.sqlite.close();
    }
  });

  it('refuses a changed supplied core alongside an unchanged retained-original round trip', async () => {
    const source = createWorkspaceDb();
    const target = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      await recordAgentEnvironmentPackageSnapshot(source, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const path = snapshotPath(source, environmentPackage);
      const retained = JSON.parse(readFileSync(path, 'utf8'));
      retained.snapshot.scope.annotation = 'inert';
      retained.contentDigest = snapshotDigest(retained.snapshot);
      writeFileSync(path, JSON.stringify(retained));
      const read = requireAgentEnvironmentPackageSnapshot(
        source,
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        environmentPackage.snapshotId
      );
      importAgentEnvironmentPackageSnapshots(target, [read]);
      const publishedBytes = readFileSync(snapshotPath(target, environmentPackage), 'utf8');
      Object.assign(read.snapshot, { packageId: 'aep_changed' });
      expect(() => importAgentEnvironmentPackageSnapshots(target, [read])).toThrow(
        'retained core mismatch'
      );
      expect(readFileSync(snapshotPath(target, environmentPackage), 'utf8')).toBe(publishedBytes);
    } finally {
      source.sqlite.close();
      target.sqlite.close();
    }
  });

  it.each([
    ['scope'],
    ['scope', 'triggerActor'],
    ['agent'],
    ['agent', 'instructions', 0],
    ['agent', 'instructions', 0, 'integrity'],
    ['observability'],
    ['observability', 'captureCoverage'],
    ['observability', 'audit'],
    ['runtime'],
    ['runtime', 'image'],
    ['control', 'transcript'],
  ])('reads and republishes descriptive AEP annotations at %j', async (...path) => {
    const source = createWorkspaceDb();
    const target = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    environmentPackage.agent.instructions = [
      {
        id: 'instruction_fact',
        kind: 'reference',
        sourceRef: 'instructions://fact',
        workerPath: '/openkit/instructions/fact.md',
        integrity: { sha256: 'a'.repeat(64) },
      },
    ];
    try {
      await recordAgentEnvironmentPackageSnapshot(source, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const retained = JSON.parse(readFileSync(snapshotPath(source, environmentPackage), 'utf8'));
      let annotated = retained.snapshot;
      for (const key of path) annotated = annotated[key];
      annotated.annotation = 'inert';
      retained.annotation = 'record';
      retained.retainedSnapshot = { ignored: 'untrusted metadata cannot replace snapshot bytes' };
      retained.contentDigest = snapshotDigest(retained.snapshot);
      writeFileSync(snapshotPath(source, environmentPackage), JSON.stringify(retained));
      const read = requireAgentEnvironmentPackageSnapshot(
        source,
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        environmentPackage.snapshotId
      );
      expect(read).not.toHaveProperty('annotation');
      expect(read.snapshot).toEqual(environmentPackage);
      importAgentEnvironmentPackageSnapshots(target, [read]);
      const reread = requireAgentEnvironmentPackageSnapshot(
        target,
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        environmentPackage.snapshotId
      );
      expect(reread.retainedSnapshot).toEqual(retained.snapshot);
      expect(
        snapshotDigest(
          JSON.parse(readFileSync(snapshotPath(target, environmentPackage), 'utf8')).snapshot
        )
      ).toBe(retained.contentDigest);
    } finally {
      source.sqlite.close();
      target.sqlite.close();
    }
  });

  it('rejects altered stored content even when the altered transcript field would be ignored', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    try {
      await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const path = snapshotPath(workspaceDb, environmentPackage);
      const retained = JSON.parse(readFileSync(path, 'utf8'));
      retained.snapshot.control.transcript.artifactsPath = '/openkit/session/artifacts.jsonl';
      retained.contentDigest = createHash('sha256')
        .update(JSON.stringify(retained.snapshot))
        .digest('hex');
      writeFileSync(path, `${JSON.stringify(retained)}\n`);
      // Establish the valid retained record before testing a mutation hidden from the live projection.
      requireAgentEnvironmentPackageSnapshot(
        workspaceDb,
        'ws_00000000-0000-73c3-900f-8d310e4ba201',
        environmentPackage.snapshotId
      );
      retained.snapshot.control.transcript.artifactsPath = '/openkit/session/changed.jsonl';
      writeFileSync(path, `${JSON.stringify(retained)}\n`);

      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          environmentPackage.snapshotId
        )
      ).toThrow('Agent environment package snapshot digest mismatch');
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('rejects the retired embedded schema version through every normal ledger path', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();

    try {
      const record = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const legacyScope = { ...record.snapshot.scope } as Record<string, unknown>;
      delete legacyScope.triggerActor;
      legacyScope.userId = 'usr_00000000-0000-7000-8000-000000000001';
      const legacyRecord = {
        ...record,
        schemaVersion: 1,
        snapshot: { ...record.snapshot, schemaVersion: 4 },
      };
      legacyRecord.contentDigest = snapshotDigest(legacyRecord.snapshot);
      const legacyShape = {
        ...record,
        schemaVersion: 1,
        snapshot: { ...record.snapshot, schemaVersion: 1, scope: legacyScope },
      };
      legacyShape.contentDigest = snapshotDigest(legacyShape.snapshot);
      writeFileSync(
        snapshotPath(workspaceDb, environmentPackage),
        `${JSON.stringify(legacyRecord)}\n`
      );

      for (const operation of [
        () =>
          requireAgentEnvironmentPackageSnapshot(
            workspaceDb,
            'ws_00000000-0000-73c3-900f-8d310e4ba201',
            environmentPackage.snapshotId
          ),
        async () =>
          await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
            createdAt: '2026-07-06T00:00:02.000Z',
            environmentPackage: legacyRecord.snapshot as never,
          }),
      ]) {
        try {
          await operation();
          throw new Error('Expected retired schemaVersion rejection.');
        } catch (error) {
          expect((error as Error).cause).toMatchObject({
            issues: expect.arrayContaining([expect.objectContaining({ path: ['schemaVersion'] })]),
          });
        }
      }

      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          environmentPackage.snapshotId
        )
      ).toThrow('The retained record could not be read.');
      expect(() =>
        listExportableAgentEnvironmentPackageSnapshots(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      ).toThrow('The retained record could not be read.');
      expect(() =>
        recordAgentEnvironmentPackageSnapshot(workspaceDb, {
          createdAt: '2026-07-06T00:00:02.000Z',
          environmentPackage: legacyRecord.snapshot as never,
        })
      ).toThrow('The agent environment snapshot could not be prepared.');
      expect(() =>
        importAgentEnvironmentPackageSnapshots(workspaceDb, [legacyRecord as never])
      ).toThrow(/schemaVersion/);
      expect(() =>
        importAgentEnvironmentPackageSnapshots(workspaceDb, [legacyShape as never])
      ).toThrow();
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('fails closed when canonical snapshot content, lineage, or digest is tampered', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();

    try {
      const record = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const path = snapshotPath(workspaceDb, environmentPackage);
      const tamperedRecords = [
        {
          ...record,
          snapshot: { ...record.snapshot, packageId: 'aep_tampered' },
        },
        { ...record, launchId: 'launch_00000000-0000-7a2c-a8aa-2e6e0f27a26d' },
        { ...record, contentDigest: '0'.repeat(64) },
      ];

      mkdirSync(dirname(path), { recursive: true });
      for (const tamperedRecord of tamperedRecords) {
        writeFileSync(path, `${JSON.stringify(tamperedRecord, null, 2)}\n`);

        expect
          .soft(() =>
            requireAgentEnvironmentPackageSnapshot(
              workspaceDb,
              'ws_00000000-0000-73c3-900f-8d310e4ba201',
              environmentPackage.snapshotId
            )
          )
          .toThrow();
        expect
          .soft(() =>
            listExportableAgentEnvironmentPackageSnapshots(
              workspaceDb,
              'ws_00000000-0000-73c3-900f-8d310e4ba201'
            )
          )
          .toThrow();
      }
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('rejects symbolic links for canonical snapshot and session entries', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();

    try {
      const record = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const path = snapshotPath(workspaceDb, environmentPackage);
      const linkedSnapshotTarget = `${path}.target`;

      writeFileSync(linkedSnapshotTarget, `${JSON.stringify(record, null, 2)}\n`);
      rmSync(path);
      symlinkSync(linkedSnapshotTarget, path);
      expect(() =>
        requireAgentEnvironmentPackageSnapshot(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201',
          environmentPackage.snapshotId
        )
      ).toThrow();
      expect(() =>
        listExportableAgentEnvironmentPackageSnapshots(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      ).toThrow();

      const sessionRoot = dirname(dirname(path));
      const linkedSessionTarget = join(dirname(dirname(sessionRoot)), 'aep-session-symlink-target');

      rmSync(sessionRoot, { recursive: true, force: true });
      mkdirSync(join(linkedSessionTarget, 'aep-snapshots'), { recursive: true });
      writeFileSync(
        join(linkedSessionTarget, 'aep-snapshots', `${environmentPackage.snapshotId}.json`),
        `${JSON.stringify(record, null, 2)}\n`
      );
      symlinkSync(linkedSessionTarget, sessionRoot, 'dir');
      expect(() =>
        listExportableAgentEnvironmentPackageSnapshots(
          workspaceDb,
          'ws_00000000-0000-73c3-900f-8d310e4ba201'
        )
      ).toThrow();
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('A3: rejects a linked session directory on async replay and import just as canonical inventory does', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    const admission = new FileStorageAdmission(workspaceDb.dataRoot, () => 0n);

    try {
      const record = await recordAgentEnvironmentPackageSnapshotAsync(
        workspaceDb,
        {
          createdAt: '2026-07-06T00:00:01.000Z',
          environmentPackage,
        },
        admission
      );
      const path = snapshotPath(workspaceDb, environmentPackage);
      const retainedBytes = readFileSync(path);
      const sessionRoot = dirname(dirname(path));
      const linkedSessionTarget = join(
        dirname(dirname(sessionRoot)),
        'aep-session-async-symlink-target'
      );

      rmSync(sessionRoot, { recursive: true, force: true });
      mkdirSync(join(linkedSessionTarget, 'aep-snapshots'), { recursive: true });
      writeFileSync(
        join(linkedSessionTarget, 'aep-snapshots', `${environmentPackage.snapshotId}.json`),
        retainedBytes
      );
      symlinkSync(linkedSessionTarget, sessionRoot, 'dir');

      await expect(
        readAgentEnvironmentPackageSnapshotInventoryAsync(
          workspaceDb,
          environmentPackage.scope.launchId
        )
      ).rejects.toThrow();
      await expect(
        recordAgentEnvironmentPackageSnapshotAsync(
          workspaceDb,
          {
            createdAt: '2026-07-06T00:00:01.000Z',
            environmentPackage,
          },
          admission
        )
      ).rejects.toThrow();
      await expect(
        importAgentEnvironmentPackageSnapshotsAsync(workspaceDb, [record], admission)
      ).rejects.toThrow();
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('is idempotent for the same snapshot and rejects conflicting content for the same id', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();

    try {
      const first = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:01.000Z',
        environmentPackage,
      });
      const replay = await recordAgentEnvironmentPackageSnapshot(workspaceDb, {
        createdAt: '2026-07-06T00:00:02.000Z',
        environmentPackage,
      });
      const conflictingPackage = AgentEnvironmentPackageSchema.parse({
        ...environmentPackage,
        scope: { ...environmentPackage.scope, requestId: 'req_conflict' },
      });

      expect(replay).toEqual(first);
      expect(() =>
        recordAgentEnvironmentPackageSnapshot(workspaceDb, {
          createdAt: '2026-07-06T00:00:03.000Z',
          environmentPackage: conflictingPackage,
        })
      ).toThrow();
    } finally {
      workspaceDb.sqlite.close();
    }
  });

  it('records, replays, imports, and inventories AEP snapshots off-loop with create-only conflict refusal', async () => {
    const workspaceDb = createWorkspaceDb();
    const environmentPackage = await createEnvironmentPackage();
    const admission = new FileStorageAdmission(workspaceDb.dataRoot, () => 0n);

    try {
      expect(
        await readAgentEnvironmentPackageSnapshotInventoryAsync(
          workspaceDb,
          environmentPackage.scope.launchId
        )
      ).toBeNull();

      const conflictingPackage = AgentEnvironmentPackageSchema.parse({
        ...environmentPackage,
        scope: { ...environmentPackage.scope, requestId: 'req_async_conflict' },
      });

      const [firstResult, secondResult] = await Promise.allSettled([
        recordAgentEnvironmentPackageSnapshotAsync(
          workspaceDb,
          { createdAt: '2026-07-06T00:00:01.000Z', environmentPackage },
          admission
        ),
        recordAgentEnvironmentPackageSnapshotAsync(
          workspaceDb,
          { createdAt: '2026-07-06T00:00:01.000Z', environmentPackage: conflictingPackage },
          admission
        ),
      ]);
      const fulfilled = [firstResult, secondResult].filter((r) => r.status === 'fulfilled');
      const rejected = [firstResult, secondResult].filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);

      const winner = (
        fulfilled[0] as PromiseFulfilledResult<
          Awaited<ReturnType<typeof recordAgentEnvironmentPackageSnapshotAsync>>
        >
      ).value;
      // Identical async replay and import succeed and preserve winner bytes.
      const replay = await recordAgentEnvironmentPackageSnapshotAsync(
        workspaceDb,
        { createdAt: '2026-07-06T00:00:02.000Z', environmentPackage: winner.snapshot },
        admission
      );
      expect(replay).toEqual(winner);
      await expect(
        importAgentEnvironmentPackageSnapshotsAsync(workspaceDb, [winner], admission)
      ).resolves.toBeUndefined();

      expect(
        await readAgentEnvironmentPackageSnapshotInventoryAsync(
          workspaceDb,
          environmentPackage.scope.launchId
        )
      ).toEqual([`${environmentPackage.snapshotId}.json`]);
    } finally {
      workspaceDb.sqlite.close();
    }
  });
});
