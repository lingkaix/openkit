// openkit-test-platform: posix

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ConfigReadSet } from '@openkit/app-api-schemas';
import Database from 'better-sqlite3';
import { afterAll, describe, expect, it } from 'vitest';
import { runOpenKitOperatorCli } from '../auth/admin-recovery.js';
import { readWorkspaceCatalogOffMain } from '../catalog/supply-storage.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  fixtureRoot,
  ok,
  openSession,
  runRestoreCommand,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { openOperator } from '../test-support/stored-credentials.js';
import { shutdownAllCoreStorageClients } from './core-write-entry.js';
import { workspaceGenerationPath, workspaceLiveDir } from './fs-layout.js';
import { EMPTY_CLOSED_THREADS } from './storage-caller.js';

afterAll(async () => {
  await disposeCores();
});

async function createAndEnableWorkspaceMcp(
  core: Core,
  workspaceId: string,
  operator: Caller,
  input: {
    readonly id: string;
    readonly expectedReadSet: ConfigReadSet;
    readonly displayName: string;
    readonly allowedTools: readonly string[];
    readonly endpoint: string;
  }
): Promise<{
  readonly mcpId: string;
  readonly bindingRevision: number;
  readonly readSet: ConfigReadSet;
}> {
  const created = ok(
    await core.call(
      'catalog.mcp-create',
      {
        workspaceId,
        id: input.id,
        expectedReadSet: input.expectedReadSet,
        displayName: input.displayName,
        allowedTools: [...input.allowedTools],
        declaration: { kind: 'http', endpoint: input.endpoint },
      },
      operator
    )
  ) as { revision: number; entry: { id: string; bindingRevision: number } };
  ok(
    await core.call(
      'catalog.mcp-binding',
      {
        workspaceId,
        expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
        mcpId: created.entry.id,
        allowedTools: [...input.allowedTools],
        bindingRevision: created.entry.bindingRevision,
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
      },
      operator
    )
  );
  const listed = ok(await core.call('catalog.mcp-list', { workspaceId }, operator)) as {
    items: Array<{ id: string; bindingRevision: number }>;
  };
  const entry = listed.items.find((item) => item.id === created.entry.id);
  expect(entry).toBeDefined();
  return {
    mcpId: created.entry.id,
    bindingRevision: entry!.bindingRevision,
    readSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
  };
}

async function createAndEnableServerMcp(
  core: Core,
  operator: Caller,
  input: {
    readonly id: string;
    readonly displayName: string;
    readonly allowedTools: readonly string[];
    readonly endpoint: string;
  }
): Promise<{ readonly mcpId: string }> {
  const listed = ok(await core.call('administration.server-mcp-list', {}, operator)) as {
    readSet: ConfigReadSet;
  };
  ok(
    await core.call(
      'administration.server-mcp-create',
      {
        id: input.id,
        displayName: input.displayName,
        allowedTools: [...input.allowedTools],
        declaration: { kind: 'http', endpoint: input.endpoint },
        expectedReadSet: listed.readSet,
      },
      operator
    )
  );
  const read = ok(
    await core.call('administration.server-mcp-read', { mcpId: input.id }, operator)
  ) as {
    readSet: ConfigReadSet;
    entry: { bindingRevision: number };
    credentialBindings: unknown[];
  };
  ok(
    await core.call(
      'administration.server-mcp-update-binding',
      {
        mcpId: input.id,
        expectedReadSet: read.readSet,
        bindingRevision: read.entry.bindingRevision,
        allowedTools: [...input.allowedTools],
        enabled: true,
        schemaPolicy: 'tracking',
        timeoutMs: 10_000,
        credentialBindings: read.credentialBindings,
      },
      operator
    )
  );
  return { mcpId: input.id };
}

describe('whole-deployment restore reconciles tools and connectors (A-FLT-71)', () => {
  it('switches off unchanged, disabled and narrowed Workspace and Server tools, including unreadable catalogs and --replaces none', async () => {
    const team = await seedTeam();
    const { workspaceId, administrator } = team;

    let core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const operator = await openOperator(core, administrator);
    // Create 3 enabled Workspace MCPs: one stays unchanged, one is disabled after backup, one has allowedTools narrowed.
    const wsKept = await createAndEnableWorkspaceMcp(core, workspaceId, operator, {
      id: 'ws-kept',
      expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
      displayName: 'WS Kept Tool',
      allowedTools: ['search_docs', 'read_doc'],
      endpoint: 'https://ws-kept.example.invalid/mcp',
    });
    const wsDisabled = await createAndEnableWorkspaceMcp(core, workspaceId, operator, {
      id: 'ws-disabled',
      expectedReadSet: wsKept.readSet,
      displayName: 'WS Disabled Tool',
      allowedTools: ['search_docs'],
      endpoint: 'https://ws-disabled.example.invalid/mcp',
    });
    const wsNarrowed = await createAndEnableWorkspaceMcp(core, workspaceId, operator, {
      id: 'ws-narrowed',
      expectedReadSet: wsDisabled.readSet,
      displayName: 'WS Narrowed Tool',
      allowedTools: ['search_docs', 'read_doc'],
      endpoint: 'https://ws-narrowed.example.invalid/mcp',
    });

    // Create 3 enabled Server MCPs: one stays unchanged, one is disabled after backup, one has allowedTools narrowed.
    const srvKept = await createAndEnableServerMcp(core, operator, {
      id: 'srv-kept',
      displayName: 'Server Kept Tool',
      allowedTools: ['list_items', 'get_item'],
      endpoint: 'https://srv-kept.example.invalid/mcp',
    });
    const srvDisabled = await createAndEnableServerMcp(core, operator, {
      id: 'srv-disabled',
      displayName: 'Server Disabled Tool',
      allowedTools: ['list_items'],
      endpoint: 'https://srv-disabled.example.invalid/mcp',
    });
    const srvNarrowed = await createAndEnableServerMcp(core, operator, {
      id: 'srv-narrowed',
      displayName: 'Server Narrowed Tool',
      allowedTools: ['list_items', 'get_item'],
      endpoint: 'https://srv-narrowed.example.invalid/mcp',
    });

    // Take backup while all 6 tools are enabled.
    const { backupId } = ok(await core.call('backup.create', {}, administrator.session)) as {
      backupId: string;
    };
    const backupRoot = join(`${team.dataRoot}.backups`, backupId);

    // After backup: disable wsDisabled + srvDisabled, and narrow allowedTools on wsNarrowed + srvNarrowed.
    {
      ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId,
            expectedReadSet: wsNarrowed.readSet,
            mcpId: wsDisabled.mcpId,
            allowedTools: ['search_docs'],
            bindingRevision: wsDisabled.bindingRevision,
            enabled: false,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
          },
          operator
        )
      );
      ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId,
            expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
            mcpId: wsNarrowed.mcpId,
            allowedTools: ['search_docs'],
            bindingRevision: wsNarrowed.bindingRevision,
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
          },
          operator
        )
      );

      const srvDisRead = ok(
        await core.call('administration.server-mcp-read', { mcpId: srvDisabled.mcpId }, operator)
      ) as {
        readSet: ConfigReadSet;
        entry: { bindingRevision: number };
        credentialBindings: unknown[];
      };
      ok(
        await core.call(
          'administration.server-mcp-update-binding',
          {
            mcpId: srvDisabled.mcpId,
            expectedReadSet: srvDisRead.readSet,
            bindingRevision: srvDisRead.entry.bindingRevision,
            allowedTools: ['list_items'],
            enabled: false,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
            credentialBindings: srvDisRead.credentialBindings,
          },
          operator
        )
      );
      const srvNarRead = ok(
        await core.call('administration.server-mcp-read', { mcpId: srvNarrowed.mcpId }, operator)
      ) as {
        readSet: ConfigReadSet;
        entry: { bindingRevision: number };
        credentialBindings: unknown[];
      };
      ok(
        await core.call(
          'administration.server-mcp-update-binding',
          {
            mcpId: srvNarrowed.mcpId,
            expectedReadSet: srvNarRead.readSet,
            bindingRevision: srvNarRead.entry.bindingRevision,
            allowedTools: ['list_items'],
            enabled: true,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
            credentialBindings: srvNarRead.credentialBindings,
          },
          operator
        )
      );
    }
    // The matching entries are still enabled in the live catalogs immediately before replacement.
    const currentWorkspace = ok(await core.call('catalog.mcp-list', { workspaceId }, operator));
    const currentServer = ok(await core.call('administration.server-mcp-list', {}, operator));
    expect(currentWorkspace.items).toContainEqual(
      expect.objectContaining({ id: wsKept.mcpId, enabled: true })
    );
    expect(currentServer.entries).toContainEqual(
      expect.objectContaining({ id: srvKept.mcpId, enabled: true })
    );
    await core.stop();

    // Case 1, 2 & 3: Ordinary restore comparing against the modified deployment.
    const comparedRoot = await copyRoot(team.dataRoot);
    const comparedBackup = await copyRoot(backupRoot);
    const comparedRun = await runRestoreCommand(
      '--backup-root',
      comparedBackup,
      '--data-root',
      comparedRoot
    );
    expect(comparedRun.code, comparedRun.output).toBe(0);
    const comparedSummary = JSON.parse(comparedRun.output) as {
      notices: string[];
      reconciliation: {
        disabledSupplyTargets: Array<{
          scope: string;
          workspaceId: string | null;
          targetKind: string;
          targetId: string;
        }>;
        counts: { disabledSupplyTargets: number };
      };
    };
    expect(comparedSummary.reconciliation.counts.disabledSupplyTargets).toBe(6);
    expect(comparedSummary.reconciliation.disabledSupplyTargets).toHaveLength(6);
    expect(comparedSummary.reconciliation.disabledSupplyTargets).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          scope: 'server',
          workspaceId: null,
          targetKind: 'mcp',
          targetId: srvKept.mcpId,
        }),
        expect.objectContaining({
          scope: 'workspace',
          workspaceId,
          targetKind: 'mcp',
          targetId: wsKept.mcpId,
        }),
        expect.objectContaining({
          scope: 'server',
          workspaceId: null,
          targetKind: 'mcp',
          targetId: srvDisabled.mcpId,
        }),
        expect.objectContaining({
          scope: 'server',
          workspaceId: null,
          targetKind: 'mcp',
          targetId: srvNarrowed.mcpId,
        }),
        expect.objectContaining({
          scope: 'workspace',
          workspaceId,
          targetKind: 'mcp',
          targetId: wsDisabled.mcpId,
        }),
        expect.objectContaining({
          scope: 'workspace',
          workspaceId,
          targetKind: 'mcp',
          targetId: wsNarrowed.mcpId,
        }),
      ])
    );
    expect(
      comparedSummary.notices.some(
        (n) =>
          n.includes(srvKept.mcpId) &&
          n.includes(srvDisabled.mcpId) &&
          n.includes(srvNarrowed.mcpId)
      )
    ).toBe(true);
    expect(
      comparedSummary.notices.some(
        (n) =>
          n.includes(workspaceId) &&
          n.includes(wsKept.mcpId) &&
          n.includes(wsDisabled.mcpId) &&
          n.includes(wsNarrowed.mcpId)
      )
    ).toBe(true);

    core = await startCore({ dataRoot: comparedRoot, mode: 'server', identified: true });
    try {
      const ownerAfter = await openSession(core, 'owner', 'sign-in');
      const adminAfter = await openSession(core, 'administrator', 'sign-in');
      const operatorAfter = await openOperator(core, adminAfter);

      // The published declarations survive, but a matching local entry cannot confirm an outside destination.
      const wsCatalog = ok(
        await core.call('catalog.mcp-list', { workspaceId }, ownerAfter.session)
      ) as { items: Array<{ id: string; enabled: boolean; allowedTools: string[] }> };
      const wsById = new Map(wsCatalog.items.map((entry) => [entry.id, entry]));
      expect(wsById.get(wsKept.mcpId)?.enabled).toBe(false);
      expect(wsById.get(wsKept.mcpId)?.allowedTools).toEqual(['search_docs', 'read_doc']);
      expect(wsById.get(wsDisabled.mcpId)?.enabled).toBe(false);
      expect(wsById.get(wsNarrowed.mcpId)?.enabled).toBe(false);
      // Narrowed tool kept its backup allowedTools (did NOT silently take over present terms) and is OFF.
      expect(wsById.get(wsNarrowed.mcpId)?.allowedTools).toEqual(['search_docs', 'read_doc']);

      const srvCatalog = ok(
        await core.call('administration.server-mcp-list', {}, operatorAfter)
      ) as { entries: Array<{ id: string; enabled: boolean; allowedTools: string[] }> };
      const srvById = new Map(srvCatalog.entries.map((entry) => [entry.id, entry]));
      expect(srvById.get(srvKept.mcpId)?.enabled).toBe(false);
      expect(srvById.get(srvKept.mcpId)?.allowedTools).toEqual(['list_items', 'get_item']);
      expect(srvById.get(srvDisabled.mcpId)?.enabled).toBe(false);
      expect(srvById.get(srvNarrowed.mcpId)?.enabled).toBe(false);
      expect(srvById.get(srvNarrowed.mcpId)?.allowedTools).toEqual(['list_items', 'get_item']);
    } finally {
      await core.stop();
    }

    // Case 4: Unreadable/corrupted replaced Workspace catalog switches all tools in that Workspace OFF
    // without refusing the restore!
    const corruptCatalogRoot = await copyRoot(team.dataRoot);
    {
      const db = new Database(
        workspaceGenerationPath(workspaceLiveDir(corruptCatalogRoot, workspaceId), workspaceId, 1)
      );
      try {
        const head = db
          .prepare(
            `SELECT revision_id FROM config_heads
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog'
               AND instance_id = 'default'`
          )
          .get(workspaceId) as { revision_id: string } | undefined;
        if (!head) throw new Error('Expected a selected Workspace supply.catalog head.');
        const updateTriggers = db
          .prepare(
            `SELECT name, sql FROM sqlite_master
             WHERE type = 'trigger' AND tbl_name = 'config_revisions' AND sql IS NOT NULL`
          )
          .all() as { name: string; sql: string }[];
        for (const trigger of updateTriggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
        try {
          db.prepare(
            `UPDATE config_revisions SET document_digest = 'sha256:${'0'.repeat(64)}'
             WHERE scope_kind = 'workspace' AND owner_id = ? AND kind = 'supply.catalog'
               AND instance_id = 'default' AND revision_id = ?`
          ).run(workspaceId, head.revision_id); // write-time-exception: damage Workspace supply.catalog so restore cannot authorize later tools
        } finally {
          for (const trigger of updateTriggers) db.exec(trigger.sql);
        }
      } finally {
        db.close();
      }
    }
    const corruptRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(backupRoot),
      '--data-root',
      corruptCatalogRoot
    );
    expect(corruptRun.code, corruptRun.output).toBe(0);
    const corruptSummary = JSON.parse(corruptRun.output) as {
      reconciliation: {
        disabledSupplyTargets: Array<{ scope: string; targetId: string }>;
      };
    };
    // The unreadable later catalog cannot authorize any of the three tools.
    expect(
      corruptSummary.reconciliation.disabledSupplyTargets
        .filter((t) => t.scope === 'workspace')
        .map((t) => t.targetId)
        .sort()
    ).toEqual([wsDisabled.mcpId, wsKept.mcpId, wsNarrowed.mcpId].sort());

    // Case 5: `--replaces none` switches ALL 6 tools (Workspace + Server) OFF without refusal.
    const noneRoot = join(await fixtureRoot(), 'restored-none-supply');
    const noneRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(backupRoot),
      '--data-root',
      noneRoot,
      '--replaces',
      'none'
    );
    expect(noneRun.code, noneRun.output).toBe(0);
    const noneSummary = JSON.parse(noneRun.output) as {
      reconciliation: { counts: { disabledSupplyTargets: number } };
    };
    expect(noneSummary.reconciliation.counts.disabledSupplyTargets).toBe(6);

    const recoveryOutput = join(await fixtureRoot(), 'recover-none-supply.json');
    const recoveryExpiresAt = new Date(Date.now() + 3_600_000).toISOString();
    await runOpenKitOperatorCli(
      [
        'admin',
        'recover-access',
        '--data-root',
        noneRoot,
        '--owner-user-id',
        administrator.userId,
        '--expires-at',
        recoveryExpiresAt,
        '--output',
        recoveryOutput,
        '--confirm',
        `issue-server-admin-token:${administrator.userId}:${recoveryExpiresAt}`,
      ],
      { write: () => undefined }
    );
    core = await startCore({ dataRoot: noneRoot, mode: 'server', identified: true });
    try {
      // With no replaced Core there is no sign-in proof. Use the new operator Token for both reads.
      const recovery = JSON.parse(await readFile(recoveryOutput, 'utf8')) as { token: string };
      const operatorAfter = { authorization: `Bearer ${recovery.token}` };
      const wsCatalog = ok(await core.call('catalog.mcp-list', { workspaceId }, operatorAfter)) as {
        items: Array<{ id: string; enabled: boolean }>;
      };
      expect(wsCatalog.items.map((entry) => entry.id)).toEqual(
        expect.arrayContaining([wsKept.mcpId, wsDisabled.mcpId, wsNarrowed.mcpId])
      );
      expect(wsCatalog.items.every((entry) => entry.enabled === false)).toBe(true);
      const srvCatalog = ok(
        await core.call('administration.server-mcp-list', {}, operatorAfter)
      ) as { entries: Array<{ id: string; enabled: boolean }> };
      expect(srvCatalog.entries.map((entry) => entry.id)).toEqual(
        expect.arrayContaining([srvKept.mcpId, srvDisabled.mcpId, srvNarrowed.mcpId])
      );
      expect(srvCatalog.entries.every((entry) => entry.enabled === false)).toBe(true);
    } finally {
      await core.stop();
    }
  }, 180_000);

  it('clears MCP personActions for matching and later closed bindings and with --replaces none', async () => {
    const team = await seedTeam();
    const { workspaceId, administrator } = team;
    const personTool = {
      name: 'search_docs',
      effect: 'read' as const,
      definition: {
        name: 'search_docs',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          additionalProperties: false,
        },
      },
    };

    const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
    const operator = await openOperator(core, administrator);

    const openPersonOnlyMcp = async (id: string, expectedReadSet: ConfigReadSet) => {
      const created = ok(
        await core.call(
          'catalog.mcp-create',
          {
            workspaceId,
            id,
            expectedReadSet,
            displayName: `Person MCP ${id}`,
            allowedTools: ['search_docs'],
            declaration: { kind: 'http', endpoint: `https://${id}.example.invalid/mcp` },
          },
          operator
        )
      ) as { revision: number; entry: { id: string; bindingRevision: number } };
      ok(
        await core.call(
          'catalog.mcp-binding',
          {
            workspaceId,
            expectedReadSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
            mcpId: created.entry.id,
            allowedTools: ['search_docs'],
            bindingRevision: created.entry.bindingRevision,
            enabled: false,
            schemaPolicy: 'tracking',
            timeoutMs: 10_000,
            personActions: { tools: [personTool], credentialBindings: [] },
          },
          operator
        )
      );
      const listed = ok(await core.call('catalog.mcp-list', { workspaceId }, operator)) as {
        items: Array<{ id: string; bindingRevision: number }>;
      };
      const entry = listed.items.find((item) => item.id === created.entry.id);
      expect(entry).toBeDefined();
      return {
        mcpId: created.entry.id,
        bindingRevision: entry!.bindingRevision,
        readSet: ok(await core.call('catalog.read', { workspaceId }, operator)).readSet,
      };
    };

    const kept = await openPersonOnlyMcp(
      'ws-person-kept',
      ok(await core.call('catalog.read', { workspaceId }, operator)).readSet
    );
    const closed = await openPersonOnlyMcp('ws-person-closed', kept.readSet);

    const { backupId } = ok(await core.call('backup.create', {}, administrator.session)) as {
      backupId: string;
    };
    const backupRoot = join(`${team.dataRoot}.backups`, backupId);

    // Close personActions on ws-person-closed after backup while leaving ws-person-kept unchanged.
    ok(
      await core.call(
        'catalog.mcp-binding',
        {
          workspaceId,
          expectedReadSet: closed.readSet,
          mcpId: closed.mcpId,
          allowedTools: ['search_docs'],
          bindingRevision: closed.bindingRevision,
          enabled: false,
          schemaPolicy: 'tracking',
          timeoutMs: 10_000,
          personActions: null,
        },
        operator
      )
    );
    await core.stop();

    const readBindings = async (dataRoot: string) => {
      await shutdownAllCoreStorageClients({ drain: true });
      const catalog = await readWorkspaceCatalogOffMain(dataRoot, workspaceId, {
        kind: 'user',
        userId: administrator.userId,
        isDeploymentAdministrator: true,
        closed: EMPTY_CLOSED_THREADS,
      });
      return new Map(catalog.mcp.bindings.map((binding) => [binding.entryId, binding]));
    };

    const currentBindings = await readBindings(team.dataRoot);
    expect(currentBindings.get(kept.mcpId)?.personActions).toBeDefined();
    expect(currentBindings.get(closed.mcpId)?.personActions).toBeUndefined();

    const comparedRoot = await copyRoot(team.dataRoot);
    const comparedRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(backupRoot),
      '--data-root',
      comparedRoot
    );
    expect(comparedRun.code, comparedRun.output).toBe(0);
    const comparedSummary = JSON.parse(comparedRun.output) as {
      reconciliation: {
        disabledSupplyTargets: Array<{
          scope: string;
          workspaceId: string | null;
          targetId: string;
        }>;
      };
    };
    expect(comparedSummary.reconciliation.disabledSupplyTargets).toHaveLength(2);
    expect(comparedSummary.reconciliation.disabledSupplyTargets).toEqual(
      expect.arrayContaining(
        [kept.mcpId, closed.mcpId].map((targetId) =>
          expect.objectContaining({ scope: 'workspace', workspaceId, targetId })
        )
      )
    );
    const comparedBindings = await readBindings(comparedRoot);
    expect(comparedBindings.get(kept.mcpId)?.enabled).toBe(false);
    expect(comparedBindings.get(kept.mcpId)?.personActions).toBeUndefined();
    expect(comparedBindings.get(closed.mcpId)?.enabled).toBe(false);
    expect(comparedBindings.get(closed.mcpId)?.personActions).toBeUndefined();

    const noneRoot = join(await fixtureRoot(), 'restored-none-person-actions');
    const noneRun = await runRestoreCommand(
      '--backup-root',
      await copyRoot(backupRoot),
      '--data-root',
      noneRoot,
      '--replaces',
      'none'
    );
    expect(noneRun.code, noneRun.output).toBe(0);
    const noneSummary = JSON.parse(noneRun.output) as {
      reconciliation: {
        disabledSupplyTargets: Array<{ targetId: string }>;
      };
    };
    expect(noneSummary.reconciliation.disabledSupplyTargets.map((t) => t.targetId).sort()).toEqual(
      [closed.mcpId, kept.mcpId].sort()
    );
    const noneBindings = await readBindings(noneRoot);
    expect(noneBindings.get(kept.mcpId)?.personActions).toBeUndefined();
    expect(noneBindings.get(closed.mcpId)?.personActions).toBeUndefined();
  }, 180_000);
});
