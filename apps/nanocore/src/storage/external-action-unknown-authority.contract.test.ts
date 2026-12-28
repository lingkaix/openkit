// openkit-test-platform: posix

import { randomUUID } from 'node:crypto';
import { digestMcpConfig } from '@openkit/config-schema';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { supplyCatalogKindDescriptor } from '../catalog/supply-catalog-sql.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { copyRoot, disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { createMcpHttpStub, type McpHttpStub } from '../test-support/mcp-http-stub.js';
import { openOperator, placeVaultKey } from '../test-support/stored-credentials.js';
import { coreDbPath, workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';

function mcpToolDef(name: string) {
  return {
    name,
    description: `Mock ${name}`,
    inputSchema: {
      type: 'object' as const,
      properties: { message: { type: 'string' } },
      required: ['message'],
    },
  };
}

function localMcp(stub?: McpHttpStub) {
  return {
    env: { OPENKIT_ALLOW_PRIVATE_MCP_ADDRESSES: '1' },
    endpoint: (target = stub!) => `${target.url}/mcp`,
  };
}

function activeWorkspaceDbPath(dataRoot: string, workspaceId: string): string {
  const coreDb = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const row = coreDb
      .prepare('SELECT active_db_generation AS gen FROM workspace_registry WHERE workspace_id = ?')
      .get(workspaceId) as { readonly gen: number } | undefined;
    if (!row) throw new Error(`Workspace ${workspaceId} not found in registry.`);
    return workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, row.gen);
  } finally {
    coreDb.close();
  }
}

describe('Supply v2 retained unknown-authority isolation (external-actions tolerant reader)', () => {
  afterAll(disposeCores);

  it('hides an unknown future person-action effect in the Supply v2 retained store while keeping healthy sibling and peer tools visible', async () => {
    const team = await seedTeam();
    const dataRoot = await copyRoot(team.dataRoot);
    await placeVaultKey(dataRoot);
    const stub = await createMcpHttpStub({ toolNames: ['read_note', 'write_note'] });
    const local = localMcp(stub);
    const core = await startCore({ dataRoot, mode: 'server', env: local.env });
    try {
      const operator = await openOperator(core, team.administrator);
      const createReqId = randomUUID();
      const created = ok(
        await core.call(
          'catalog.mcp-create',
          {
            workspaceId: team.workspaceId,
            id: 'notes',
            displayName: 'Notes Server',
            declaration: { kind: 'http', endpoint: local.endpoint(stub), headers: {} },
            expectedRevision: 0,
            requestId: createReqId,
          },
          operator,
          createReqId
        )
      ) as { readonly revision: number };
      const bindReqId = randomUUID();
      ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId: team.workspaceId,
            mcpId: 'notes',
            enabled: true,
            allowedTools: ['read_note'],
            personActions: {
              tools: [{ name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') }],
              credentialBindings: [],
            },
            expectedRevision: created.revision,
            requestId: bindReqId,
          },
          operator,
          bindReqId
        )
      );

      const beforeSearch = ok(
        await core.call(
          'action.search',
          { workspaceId: team.workspaceId, query: '', limit: 100 },
          team.owner.session
        )
      );
      expect(
        (beforeSearch.items as Array<{ key: { serverId?: string; toolName?: string } }>).some(
          (item) => item.key.serverId === 'notes' && item.key.toolName === 'read_note'
        )
      ).toBe(true);
    } finally {
      await core.stop();
    }

    // Plant a retained future-release MCP entry directly into the Supply v2 SQLite tables whose
    // personActions carries both a known read tool and an unknown future_authority effect.
    const wsDb = new Database(activeWorkspaceDbPath(dataRoot, team.workspaceId));
    try {
      const head = wsDb
        .prepare(
          `SELECT current_revision_id AS revisionId
           FROM config_heads
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default'`
        )
        .get(team.workspaceId) as { readonly revisionId: string } | undefined;
      expect(head?.revisionId).toBeTruthy();
      const revisionId = head!.revisionId;
      const futureDecl = { kind: 'http' as const, endpoint: local.endpoint(stub), headers: {} };
      const futureDigest = digestMcpConfig(futureDecl, null);

      const nextEntryOrd =
        Number(
          (
            wsDb
              .prepare(
                `SELECT COALESCE(MAX(ordinal), -1) AS maxOrd FROM supply_entries WHERE revision_id = ? AND family = 'mcp'`
              )
              .get(revisionId) as { readonly maxOrd: number }
          ).maxOrd
        ) + 1;
      const nextVerOrd =
        Number(
          (
            wsDb
              .prepare(
                `SELECT COALESCE(MAX(ordinal), -1) AS maxOrd FROM supply_revision_versions WHERE revision_id = ? AND family = 'mcp'`
              )
              .get(revisionId) as { readonly maxOrd: number }
          ).maxOrd
        ) + 1;

      wsDb
        .prepare(
          `INSERT INTO supply_entries (
             revision_id, family, entry_id, ordinal, availability, selected_digest, display_name, description, removed
           ) VALUES (?, 'mcp', 'future-srv', ?, 'available', ?, 'Future Server', NULL, 0)`
        )
        .run(revisionId, nextEntryOrd, futureDigest);
      wsDb
        .prepare(
          `INSERT OR IGNORE INTO supply_versions (
             family, entry_id, digest, format, created_at, mcp_transport_kind, mcp_endpoint, package_root_digest,
             plugin_version_digest, provenance_json, publisher_label, schema_version
           ) VALUES ('mcp', 'future-srv', ?, 'openkit-mcp-config-v1', ?, 'http', ?, NULL, NULL, ?, NULL, 1)`
        )
        .run(
          futureDigest,
          new Date().toISOString(),
          futureDecl.endpoint,
          JSON.stringify({ pluginMemberKey: null, sourceCommit: null, uploadedSourceId: null })
        );
      wsDb
        .prepare(
          `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
           VALUES (?, 'mcp', 'future-srv', ?, ?)`
        )
        .run(revisionId, futureDigest, nextVerOrd);
      wsDb
        .prepare(
          `INSERT INTO supply_mcp_bindings (
             revision_id, entry_id, enabled, timeout_ms, schema_policy, pinned_schema_snapshot_id,
             package_data_key, binding_revision, allowed_tools_json, credential_bindings_json, person_actions_json
           ) VALUES (?, 'future-srv', 1, 10000, 'tracking', NULL, 'future-srv', 1, ?, '[]', ?)`
        )
        .run(
          revisionId,
          JSON.stringify(['read_note', 'future_tool']),
          JSON.stringify({
            futureSection: 'kept-on-read',
            tools: [
              { name: 'read_note', effect: 'read', definition: mcpToolDef('read_note') },
              {
                name: 'future_tool',
                effect: 'future_authority',
                definition: mcpToolDef('future_tool'),
              },
            ],
            credentialBindings: [],
          })
        );

      // Re-seal document_digest on config_revisions to match the retained Supply v2 body.
      const tx: ConfigSqlHandle = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          wsDb.prepare(sql).get(...params) as T | undefined,
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          wsDb.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => ({
          changes: wsDb.prepare(sql).run(...params).changes,
        }),
      };
      const rawBody = supplyCatalogKindDescriptor.readBodyInTx(
        tx,
        {
          scopeKind: 'workspace',
          ownerId: team.workspaceId,
          kind: 'supply.catalog',
          instanceId: 'default',
        },
        revisionId
      );
      const updatedDigest = `sha256:${sha256CanonicalJson(rawBody)}`;
      wsDb
        .prepare(
          `UPDATE config_revisions
           SET document_digest = ?
           WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog' AND instance_id = 'default' AND revision_id = ?`
        )
        .run(updatedDigest, team.workspaceId, revisionId);
    } finally {
      wsDb.close();
    }

    const restarted = await startCore({ dataRoot, mode: 'server', env: local.env });
    try {
      const searchedAfter = ok(
        await restarted.call(
          'action.search',
          { workspaceId: team.workspaceId, query: '', limit: 100 },
          team.owner.session
        )
      );
      const itemsAfter = searchedAfter.items as Array<{
        readonly key: {
          readonly origin: string;
          readonly serverId?: string;
          readonly toolName?: string;
        };
      }>;
      expect(
        itemsAfter.some(
          (item) => item.key.serverId === 'notes' && item.key.toolName === 'read_note'
        )
      ).toBe(true);
      expect(
        itemsAfter.some(
          (item) => item.key.serverId === 'future-srv' && item.key.toolName === 'read_note'
        )
      ).toBe(true);
      expect(itemsAfter.some((item) => item.key.toolName === 'future_tool')).toBe(false);
    } finally {
      await restarted.stop();
      await stub.close();
    }
  }, 120_000);
});
