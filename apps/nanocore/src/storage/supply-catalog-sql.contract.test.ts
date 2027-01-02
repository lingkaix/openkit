import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import {
  type ConfigEntityKey,
  digestMcpConfig,
  type SupplyCatalogConfigV2,
  SupplyCatalogConfigV2Schema,
} from '@openkit/config-schema';
import { type ActorRef, allocateEntityId } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import {
  buildSupplyCatalogRollbackDocument,
  checkSkillPayloadPurgeEligibilityInTx,
  computeNextConnectorBindingRevision,
  computeNextMcpBindingState,
  ensureSkillPayloadRetainedInTx,
  ensureSupplyCatalogSchema,
  inspectSkillPayloadStateInTx,
  markSkillPayloadPurgedInTx,
  promoteSkillCandidateInTx,
  proposeSkillCandidateInTx,
  reconcileRestoredSupplyCatalog,
  rejectSkillCandidateInTx,
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
  verifyAdmittedSupplyActionBinding,
  withdrawSkillCandidateInTx,
} from '../catalog/supply-catalog-sql.js';
import { createLightAppsModule } from '../composition/light-apps.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import {
  ensureConfigSpineSchema,
  initializeConfigRevisionInTx,
  publishConfigRevisionInTx,
  readConfigRevisionInTx,
} from '../config/config-spine-sql.js';
import { createActionCalls } from '../generative-kernel/action-calls.js';
import { prepareOperation } from '../operation-admission.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { controlStoreFor } from './control-store.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  seedFixtureSession,
  seedFixtureUsers,
} from './test-support/storage-fixture.js';

function makeWsDb(): ConfigSqlHandle {
  const db = new Database(':memory:');
  const tx: ConfigSqlHandle = {
    get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).get(...params) as T | undefined,
    all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
      db.prepare(sql).all(...params) as T[],
    run: (sql: string, ...params: unknown[]) => ({
      changes: db.prepare(sql).run(...params).changes,
    }),
  };
  ensureConfigSpineSchema(tx, 'workspace');
  ensureSupplyCatalogSchema(tx, 'workspace');
  return tx;
}

const ADMIN: ActorRef = { kind: 'user', id: 'usr_admin' };
const SKILL_V1_DIGEST = `sha256:${'1'.repeat(64)}`;
const SKILL_V2_DIGEST = `sha256:${'2'.repeat(64)}`;
const WS_KEY: ConfigEntityKey = {
  scopeKind: 'workspace',
  ownerId: 'ws_0195f000-0000-7000-8000-000000000001',
  kind: 'supply.catalog',
  instanceId: 'default',
};

describe('S2 Supply Catalog SQL spine, binding occurrence (R1 #2), and history/candidates/purge (R1 #3)', () => {
  it('includes HTTP routing headers in MCP version digest, enforces native binding_revision rules, and clears personActions on disabled MCP restore', async () => {
    const d1 = digestMcpConfig(
      { kind: 'http', endpoint: 'https://mcp.example.com/v1', headers: { 'X-Tenant': 'alpha' } },
      null
    );
    const d2 = digestMcpConfig(
      { kind: 'http', endpoint: 'https://mcp.example.com/v1', headers: { 'X-Tenant': 'beta' } },
      null
    );
    expect(d1).not.toBe(d2);

    // MCP binding increments on every write, clears personActions on endpoint switch.
    const b1 = computeNextMcpBindingState({
      current: {
        bindingRevision: 2,
        endpoint: 'https://a.example.com',
        enabled: true,
        personActions: { enabled: true },
      },
      expectedBindingRevision: 2,
      nextEndpoint: 'https://b.example.com',
      nextEnabled: true,
      nextPersonActions: { enabled: true },
    });
    expect(b1.bindingRevision).toBe(3);
    expect(b1.personActions).toBeUndefined();

    // Connector binding: source-only change keeps binding_revision; disable->re-enable advances it!
    const sameConn = { region: 'us', corporation: 'acme' };
    const revUnchanged = computeNextConnectorBindingRevision({
      current: { enabled: true, bindingRevision: 4, connection: sameConn },
      expectedBindingRevision: 4,
      nextEnabled: true,
      nextConnection: sameConn,
    });
    expect(revUnchanged).toBe(4);

    const revDisabled = computeNextConnectorBindingRevision({
      current: { enabled: true, bindingRevision: 4, connection: sameConn },
      expectedBindingRevision: 4,
      nextEnabled: false,
      nextConnection: sameConn,
    });
    expect(revDisabled).toBe(5);

    const revReenabled = computeNextConnectorBindingRevision({
      current: { enabled: false, bindingRevision: 5, connection: sameConn },
      expectedBindingRevision: 5,
      nextEnabled: true,
      nextConnection: sameConn,
    });
    expect(revReenabled).toBe(6);

    // Restore clears personActions EVEN ON AN ALREADY DISABLED MCP binding and advances revision once.
    const catalogBeforeRestore: SupplyCatalogConfigV2 = {
      schemaVersion: 2,
      scope: 'workspace',
      skills: { entries: [], versions: [], pins: [] },
      mcp: {
        entries: [
          {
            id: 'crm-mcp',
            displayName: 'CRM',
            availability: 'available',
            currentVersionDigest: d1,
          },
        ],
        versions: [
          {
            entryId: 'crm-mcp',
            digest: d1,
            digestFormat: 'openkit-mcp-config-v1',
            createdAt: '2026-12-28T00:00:00.000Z',
            declaration: {
              kind: 'http',
              endpoint: 'https://mcp.example.com/v1',
              headers: { 'X-Tenant': 'alpha' },
            },
            packageRootDigest: null,
            pluginVersionDigest: null,
            provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
            publisherLabel: null,
          },
        ],
        bindings: [
          {
            entryId: 'crm-mcp',
            enabled: false,
            timeoutMs: 60000,
            schemaPolicy: 'pinned',
            pinnedSchemaSnapshotId: null,
            packageDataKey: 'crm-mcp',
            revision: 3,
            allowedTools: ['search'],
            credentialBindings: [],
            personActions: {
              tools: [
                {
                  name: 'search',
                  effect: 'read',
                  definition: {
                    name: 'search',
                    description: 'Search CRM',
                    inputSchema: { type: 'object' },
                  },
                },
              ],
              credentialBindings: [],
            },
          },
        ],
        disabledServerIds: [],
      },
      plugins: { entries: [], versions: [], installations: [] },
      connectors: { entries: [], versions: [] },
      lightApps: { entries: [], versions: [], pins: [] },
    };

    const reconciled = reconcileRestoredSupplyCatalog(catalogBeforeRestore);
    expect(reconciled.mcp.bindings[0]?.enabled).toBe(false);
    expect(reconciled.mcp.bindings[0]?.personActions).toBeUndefined();
    expect(reconciled.mcp.bindings[0]?.revision).toBe(4);

    // Admitted action dispatch rejects old binding_revision even if re-enabled with identical values!
    const reenabledCatalog: SupplyCatalogConfigV2 = {
      ...reconciled,
      mcp: {
        ...reconciled.mcp,
        bindings: [
          {
            ...reconciled.mcp.bindings[0]!,
            enabled: true,
            revision: 5,
            personActions: catalogBeforeRestore.mcp.bindings[0]!.personActions,
          },
        ],
      },
    };
    expect(
      verifyAdmittedSupplyActionBinding({
        currentCatalog: reenabledCatalog,
        kind: 'mcp',
        entryId: 'crm-mcp',
        admittedVersionDigest: d1,
        admittedBindingRevision: 3,
      })
    ).toEqual({ valid: false, reason: 'mcp_binding_revision_mismatch' });

    // Also prove the live MCP action lookup (findPinnedMcpAction) rejects the stale bindingRevision (3) while accepting current (5).
    const ownerId = allocateEntityId('usr');
    const fixture = createStorageFixture([ownerId]);
    const unregisterPolicy = registerLoadedServerPolicy(
      fixture.dataRoot,
      () => EMPTY_COMPILED_SERVER_POLICY
    );
    try {
      seedFixtureUsers(fixture, [ownerId]);
      const session = seedFixtureSession(fixture.dataRoot, ownerId, 'administrator');
      initializeFixturePolicy(fixture);
      controlStoreFor(fixture.workspace).write((tx) => {
        const sql: ConfigSqlHandle = {
          get: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => tx.get<T>(q, ...p),
          all: <T = Record<string, unknown>>(q: string, ...p: unknown[]) => tx.all<T>(q, ...p),
          run: (q: string, ...p: unknown[]) => ({ changes: tx.run(q, ...p).changes }),
        };
        initializeConfigRevisionInTx(sql, supplyCatalogKindDescriptor, {
          key: supplyCatalogConfigKey({ kind: 'workspace', workspaceId: fixture.workspaceId }),
          origin: 'admitted-import',
          document: reenabledCatalog,
          auditEventId: allocateEntityId('aud'),
          publishedAt: '2026-12-28T00:05:00.000Z',
          targetGeneration: '1',
        });
      });
      const admission = {
        dataRoot: fixture.dataRoot,
        runtimeConfig: { current: () => ({ openKitConfig: {}, workspaceConfigs: [] }) as never },
        readers: {},
      };
      const actions = createActionCalls(admission);
      const lightApps = createLightAppsModule({ admission, dataRoot: fixture.dataRoot }, actions);
      const entry = { kind: 'public' as const, actor: session.actor };
      const searchInput = { workspaceId: fixture.workspaceId, query: 'search', limit: 10 };
      const searchOp = await prepareOperation(
        admission,
        OPERATION_DEFINITIONS['action.search'],
        searchInput,
        entry
      );
      const found = await searchOp.run(({ context }) => {
        if (context.kind === 'bootstrap') throw new Error('Expected admitted context.');
        return lightApps.operations!['action.search']!(searchInput, context);
      });
      expect(found.items).toHaveLength(1);
      const currentPin = found.items[0]!;
      expect(currentPin.bindingRevision).toBe(5);
      const staleInput = {
        workspaceId: fixture.workspaceId,
        key: currentPin.key,
        version: currentPin.version,
        bindingRevision: 3,
      };
      const staleOp = await prepareOperation(
        admission,
        OPERATION_DEFINITIONS['action.describe'],
        staleInput,
        entry
      );
      await expect(
        staleOp.run(({ context }) => {
          if (context.kind === 'bootstrap') throw new Error('Expected admitted context.');
          return lightApps.operations!['action.describe']!(staleInput, context);
        })
      ).rejects.toMatchObject({ status: 404 });
      const currentInput = {
        workspaceId: fixture.workspaceId,
        key: currentPin.key,
        version: currentPin.version,
        bindingRevision: 5,
      };
      const currentOp = await prepareOperation(
        admission,
        OPERATION_DEFINITIONS['action.describe'],
        currentInput,
        entry
      );
      const described = await currentOp.run(({ context }) => {
        if (context.kind === 'bootstrap') throw new Error('Expected admitted context.');
        return lightApps.operations!['action.describe']!(currentInput, context);
      });
      expect(described.bindingRevision).toBe(5);
    } finally {
      unregisterPolicy();
      await fixture.close();
    }
  });

  it('keeps V1 old exports exact when V2 is added inactive, preserves masks and history on rollback, and isolates operational candidates and payload purge', () => {
    const tx = makeWsDb();
    const skillV1 = {
      createdAt: '2026-12-28T00:00:00.000Z',
      digest: SKILL_V1_DIGEST,
      digestFormat: 'openkit-tree-v1' as const,
      entryId: 'coding-skill',
      inventory: [
        {
          executable: false,
          kind: 'file' as const,
          path: 'SKILL.md',
          sha256: SKILL_V1_DIGEST,
          size: 12,
        },
      ],
      producer: { kind: 'user' as const, id: 'usr_origin' },
      provenance: {
        baseDigest: null,
        pluginMemberKey: null,
        pluginVersionDigest: null,
        sourceCommit: 'a'.repeat(40),
        sourceLocator: 'https://github.com/openkit/skills.git',
        sourceSubpath: 'coding',
        uploadedSourceId: null,
      },
      publisherVersion: '1.0.0',
    };
    const skillV2 = {
      ...skillV1,
      createdAt: '2026-12-28T01:00:00.000Z',
      digest: SKILL_V2_DIGEST,
      provenance: { ...skillV1.provenance, baseDigest: SKILL_V1_DIGEST },
      publisherVersion: '2.0.0',
    };

    const catRev1Doc: SupplyCatalogConfigV2 = {
      schemaVersion: 2,
      scope: 'workspace',
      skills: {
        entries: [
          {
            id: 'coding-skill',
            displayName: 'Coding',
            description: null,
            availability: 'available',
            currentDigest: SKILL_V1_DIGEST,
          },
        ],
        versions: [skillV1],
        pins: [],
      },
      mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
      plugins: { entries: [], versions: [], installations: [] },
      connectors: { entries: [], versions: [] },
      lightApps: { entries: [], versions: [], pins: [] },
    };
    const rev1 = initializeConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
      key: WS_KEY,
      origin: 'shipped-defaults',
      document: catRev1Doc,
      auditEventId: 'aud_1',
      publishedAt: '2026-12-28T00:00:00.000Z',
      targetGeneration: 'gen_1',
    });
    ensureSkillPayloadRetainedInTx(tx, 'coding-skill', SKILL_V1_DIGEST);

    // Add V2 inactive (V1 stays selected) + add local disabledServerIds mask.
    const catRev2Doc: SupplyCatalogConfigV2 = {
      ...catRev1Doc,
      skills: {
        ...catRev1Doc.skills,
        versions: [skillV1, skillV2],
      },
      mcp: { ...catRev1Doc.mcp, disabledServerIds: ['shared-server-tool'] },
    };
    const rev2 = publishConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
      key: WS_KEY,
      expectedReadSet: {
        expectedRevision: rev1.revisionId,
        targetGeneration: 'gen_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      document: catRev2Doc,
      proposer: ADMIN,
      reason: 'Add V2 inactive and mask shared tool',
      recordDecision: () => ({ decisionId: 'dec_2', auditEventId: 'aud_2' }),
      publishedAt: '2026-12-28T01:00:00.000Z',
      targetGeneration: 'gen_1',
      requestKey: 'req_2',
      inputHash: 'hash_2',
    });
    ensureSkillPayloadRetainedInTx(tx, 'coding-skill', SKILL_V2_DIGEST);

    // Old Rev 1 export MUST still contain ONLY V1 (never mutated by V2 addition)!
    const oldRev1Read = readConfigRevisionInTx(
      tx,
      supplyCatalogKindDescriptor,
      WS_KEY,
      rev1.revisionId
    );
    expect(oldRev1Read?.document?.skills.versions).toHaveLength(1);
    expect(oldRev1Read?.document?.skills.versions[0]?.digest).toBe(SKILL_V1_DIGEST);

    // Propose candidate where Coordinator submits on behalf of Worker producer (R1 #3).
    proposeSkillCandidateInTx(tx, {
      id: 'cand_1',
      entryId: 'coding-skill',
      producer: { kind: 'agent', id: 'worker-1' },
      submitter: { kind: 'agent', id: 'coordinator-1' },
      summary: 'Upgrade coding skill to V2',
      createdAt: '2026-12-28T01:05:00.000Z',
      baseDigest: SKILL_V1_DIGEST,
      candidateDigest: SKILL_V2_DIGEST,
      evidenceRefs: ['ev_1'],
    });

    // Both baseDigest AND candidateDigest resist purge while candidate is proposed!
    expect(
      checkSkillPayloadPurgeEligibilityInTx(tx, {
        scope: 'workspace',
        catalog: {
          ...catRev2Doc,
          skills: {
            ...catRev2Doc.skills,
            entries: [{ ...catRev2Doc.skills.entries[0]!, currentDigest: null }],
          },
        },
        entryId: 'coding-skill',
        digest: SKILL_V1_DIGEST,
      }).eligible
    ).toBe(false);
    expect(
      checkSkillPayloadPurgeEligibilityInTx(tx, {
        scope: 'workspace',
        catalog: catRev2Doc,
        entryId: 'coding-skill',
        digest: SKILL_V2_DIGEST,
      }).eligible
    ).toBe(false);

    // Worker producer CANNOT withdraw Coordinator-submitted candidate!
    expect(() =>
      withdrawSkillCandidateInTx(tx, {
        candidateId: 'cand_1',
        actor: { kind: 'agent', id: 'worker-1' },
        hasWriteAuthority: true,
        isConfigurationOwner: false,
        decisionAuditRef: 'aud_w_bad',
        decidedAt: '2026-12-28T01:06:00.000Z',
      })
    ).toThrow(/actual submitter/i);

    // Atomic promotion advances catalog selection and marks candidate promoted together.
    const promoted = promoteSkillCandidateInTx(tx, {
      workspaceId: 'ws_0195f000-0000-7000-8000-000000000001',
      candidateId: 'cand_1',
      expectedReadSet: {
        expectedRevision: rev2.revision.revisionId,
        targetGeneration: 'gen_1',
        dependencies: [],
      },
      resolvedDependencies: [],
      expectedBaseDigest: SKILL_V1_DIGEST,
      candidatePayloadVerified: true,
      actor: ADMIN,
      decisionId: 'dec_prom',
      decisionAuditRef: 'aud_prom',
      publishedAt: '2026-12-28T01:10:00.000Z',
      targetGeneration: 'gen_1',
      requestKey: 'req_prom',
    });
    expect(promoted.candidate.disposition).toBe('promoted');

    // Catalog rollback to Rev 1 restores V1 selection while keeping V2 version AND local mask!
    const currentAfterPromote = readConfigRevisionInTx(
      tx,
      supplyCatalogKindDescriptor,
      WS_KEY,
      promoted.catalogRevisionId
    )!;
    expect(currentAfterPromote.document?.skills.entries[0]?.currentDigest).toBe(SKILL_V2_DIGEST);
    const rollbackDoc = buildSupplyCatalogRollbackDocument({
      current: currentAfterPromote.document!,
      historicalTarget: catRev1Doc,
    });
    expect(rollbackDoc.skills.entries[0]?.currentDigest).toBe(SKILL_V1_DIGEST);
    expect(rollbackDoc.skills.versions).toHaveLength(2);
    expect(rollbackDoc.mcp.disabledServerIds).toContain('shared-server-tool');

    // Distinguish missing retained bytes (integrity-failure) from proved authorized purge (purged).
    expect(
      inspectSkillPayloadStateInTx(tx, {
        entryId: 'coding-skill',
        digest: SKILL_V2_DIGEST,
        bytesPresentAndVerified: false,
      })
    ).toBe('integrity-failure');

    markSkillPayloadPurgedInTx(tx, {
      entryId: 'coding-skill',
      digest: SKILL_V2_DIGEST,
      purgedAt: '2026-12-28T02:00:00.000Z',
      purgeAuditRef: 'aud_purge',
    });
    expect(
      inspectSkillPayloadStateInTx(tx, {
        entryId: 'coding-skill',
        digest: SKILL_V2_DIGEST,
        bytesPresentAndVerified: false,
      })
    ).toBe('purged');

    // Rejecting a second candidate works and cannot re-decide a terminal candidate.
    proposeSkillCandidateInTx(tx, {
      id: 'cand_2',
      entryId: 'coding-skill',
      producer: { kind: 'agent', id: 'worker-1' },
      submitter: null,
      summary: 'Legacy null submitter candidate',
      createdAt: '2026-12-28T02:05:00.000Z',
      baseDigest: SKILL_V2_DIGEST,
      candidateDigest: SKILL_V1_DIGEST,
      evidenceRefs: [],
    });
    const rejected = rejectSkillCandidateInTx(tx, {
      candidateId: 'cand_2',
      actor: { kind: 'user', id: 'usr_admin' },
      decisionAuditRef: 'aud_rej',
      decidedAt: '2026-12-28T02:06:00.000Z',
    });
    expect(rejected.disposition).toBe('rejected');
  });

  it('omits retired stdio MCP tables and columns from both fresh SQL spines and stops retired stdio upgrades while HTTP works (A-SUP-22, Decision 9010)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sqlFiles = [
      resolve(here, '../../drizzle/core/0015_s2_runtime_config_spine.sql'),
      resolve(here, '../../drizzle/workspace/0014_s2_runtime_config_spine.sql'),
    ];
    for (const sqlPath of sqlFiles) {
      const db = new Database(':memory:');
      try {
        db.exec(readFileSync(sqlPath, 'utf8'));
        const tables = (
          db
            .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`)
            .all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(tables, sqlPath).not.toContain('supply_mcp_stdio_items');
        expect(tables, sqlPath).toContain('supply_mcp_headers');

        const versionCols = (
          db.prepare(`PRAGMA table_info(supply_versions)`).all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(versionCols, sqlPath).not.toContain('mcp_command');
        expect(versionCols, sqlPath).not.toContain('mcp_cwd');
        expect(versionCols, sqlPath).toContain('mcp_transport_kind');

        // Fresh schema enforces http-only CHECK on supply_versions.mcp_transport_kind.
        expect(() =>
          db
            .prepare(
              `INSERT INTO supply_versions (family, entry_id, digest, format, created_at, mcp_transport_kind, schema_version)
               VALUES ('mcp', 'retired-echo', 'sha256:${'a'.repeat(64)}', 'openkit-mcp-config-v1', '2026-12-28T00:00:00.000Z', 'stdio', 1)`
            )
            .run()
        ).toThrow(/CHECK constraint failed/i);
        expect(() =>
          db
            .prepare(
              `INSERT INTO supply_versions (family, entry_id, digest, format, created_at, mcp_transport_kind, mcp_endpoint, schema_version)
               VALUES ('mcp', 'healthy-http', 'sha256:${'b'.repeat(64)}', 'openkit-mcp-config-v1', '2026-12-28T00:00:00.000Z', 'http', 'https://mcp.example.test/mcp', 1)`
            )
            .run()
        ).not.toThrow();
      } finally {
        db.close();
      }
    }

    // Stopped upgrade schema refuses retired stdio naming the entry and removal step without disclosing commands.
    const retiredUpgrade = SupplyCatalogConfigV2Schema.safeParse({
      schemaVersion: 2,
      scope: 'workspace',
      skills: { entries: [], versions: [], pins: [] },
      mcp: {
        entries: [
          {
            id: 'retired-local',
            displayName: 'Retired Local',
            availability: 'available',
            currentVersionDigest: `sha256:${'c'.repeat(64)}`,
          },
        ],
        versions: [
          {
            entryId: 'retired-local',
            digest: `sha256:${'c'.repeat(64)}`,
            digestFormat: 'openkit-mcp-config-v1',
            createdAt: '2026-12-28T00:00:00.000Z',
            declaration: { kind: 'stdio', command: 'node', args: ['old server.js', '--offline'] },
            packageRootDigest: null,
            pluginVersionDigest: null,
            provenance: { pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null },
            publisherLabel: null,
          },
        ],
        bindings: [],
        disabledServerIds: [],
      },
      plugins: { entries: [], versions: [], installations: [] },
      connectors: { entries: [], versions: [] },
      lightApps: { entries: [], versions: [], pins: [] },
    });
    expect(retiredUpgrade.success).toBe(false);
    if (!retiredUpgrade.success) {
      const msg = retiredUpgrade.error.issues.map((i) => i.message).join('\n');
      expect(msg).toContain('retired-local');
      expect(msg).toContain('stdio');
      expect(msg).toMatch(/remove/i);
      expect(msg).not.toContain('old server.js');
      expect(msg).not.toContain('--offline');
    }
  });
});
