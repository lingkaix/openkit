// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { bootConfigPath, legacyMixedServerConfigPath } from '../config/boot-config.js';
import {
  initializeFreshCoreShippedDefaultsInTx,
  loadVerifiedShippedCoreDefaults,
} from '../config/fresh-core-defaults.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { ensureInitialPolicyRevisionInTx } from '../policy/policy-revision-kind.js';
import { disposeCores, fixtureRoot, ok, startCore } from '../test-support/core-process.js';
import { prepareDatabases } from './boot-preparation.js';
import { controlStoreFor } from './control-store.js';
import { openCoreDbWithIntegrityCheck } from './db.js';
import { coreDbPath, ensureLayout, readDataRootLayoutMarker } from './fs-layout.js';
import { requireInstallationAuditIdInTx } from './installation-audit.js';
import { applyMigrations } from './migrate.js';

const DEV_IMAGE = SOURCE_BUILD_WORKER_IMAGE;
const tempRoots: string[] = [];

afterAll(disposeCores);
afterEach(() => {
  for (const dir of tempRoots.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempRoot(prefix: string): string {
  const dir = join(tmpdir(), `${prefix}-${randomUUID()}`);
  mkdirSync(dir, { recursive: true });
  tempRoots.push(dir);
  return dir;
}

describe('Fresh Core shipped defaults initialization (wave2-l3-1228 74b0f40a / S2 §§4.6–4.7, 5.4)', () => {
  it('initializes verified shipped defaults on untouched fresh local Core, survives restart, preserves intentional removal, and keeps mixed-root refusal intact', async () => {
    const dataRoot = join(await fixtureRoot(), 'fresh-local');
    const first = await startCore({ dataRoot });
    let initialOpenAiRevisionId: string;
    let initialCodexRevisionId: string;
    let initialOpencodeRevisionId: string;
    let deploymentId: string;

    try {
      deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;

      // 1. Untouched public diagnostics.setup includes real openai provider, blocked Codex and
      //    OpenCode Agents, and NO simulator, with ZERO fallback legacy config files on disk.
      const diagnostics = ok(await first.call('diagnostics.setup')) as {
        readonly providers: readonly { readonly id: string }[];
        readonly agents: readonly {
          readonly id: string;
          readonly readiness: { readonly status: string };
        }[];
      };
      expect(diagnostics.providers.map((p) => p.id)).toContain('openai');
      expect(diagnostics.agents).toContainEqual(
        expect.objectContaining({
          id: 'agent_codex_host',
          readiness: expect.objectContaining({ status: 'blocked' }),
        })
      );
      expect(diagnostics.agents).toContainEqual(
        expect.objectContaining({
          id: 'agent_opencode_server',
          readiness: expect.objectContaining({ status: 'blocked' }),
        })
      );
      expect(diagnostics.agents.some((a) => a.id.includes('simulator'))).toBe(false);

      // Zero legacy runtime files created on disk.
      expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);
      expect(existsSync(join(dataRoot, 'config', 'gateway.jsonc'))).toBe(false);
      expect(existsSync(join(dataRoot, 'config', 'model-presets.jsonc'))).toBe(false);
      expect(existsSync(join(dataRoot, 'config', 'internal-role-profiles.jsonc'))).toBe(false);
      expect(
        existsSync(join(dataRoot, 'config', 'providers'))
          ? readdirSync(join(dataRoot, 'config', 'providers'))
          : []
      ).toEqual([]);
      expect(
        existsSync(join(dataRoot, 'config', 'agents'))
          ? readdirSync(join(dataRoot, 'config', 'agents'))
          : []
      ).toEqual([]);

      // Public config.read confirms shipped-defaults origin, real deploymentId, and real Audit ID.
      const openAiRead = ok(
        await first.call('config.read', {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'openai' },
        })
      ) as {
        readonly currentRevisionId: string;
        readonly selectedRevision: {
          readonly origin: string;
          readonly auditEventId: string;
        };
      };
      const codexRead = ok(
        await first.call('config.read', {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'agent',
            instanceId: 'agent_codex_host',
          },
        })
      ) as { readonly currentRevisionId: string };
      const opencodeRead = ok(
        await first.call('config.read', {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'agent',
            instanceId: 'agent_opencode_server',
          },
        })
      ) as { readonly currentRevisionId: string };

      expect(openAiRead.selectedRevision.origin).toBe('shipped-defaults');
      initialOpenAiRevisionId = openAiRead.currentRevisionId;
      initialCodexRevisionId = codexRead.currentRevisionId;
      initialOpencodeRevisionId = opencodeRead.currentRevisionId;
    } finally {
      expect(await first.stop()).toBe(0);
    }

    // Verify directly in stopped core.sqlite that all shipped revisions bind the real
    // core.initialize Audit event and real deploymentId (no invented Audit IDs).
    const inspectDb = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const installSetting = inspectDb
        .prepare(`SELECT value FROM server_settings WHERE key = 'storage.installation-audit-id'`)
        .get() as { readonly value: string } | undefined;
      expect(installSetting?.value).toBeTruthy();
      const auditRow = inspectDb
        .prepare(
          `SELECT audit_event_id, action, outcome, workspace_id FROM audit_events WHERE audit_event_id = ?`
        )
        .get(installSetting!.value) as
        | {
            readonly audit_event_id: string;
            readonly action: string;
            readonly outcome: string;
            readonly workspace_id: string | null;
          }
        | undefined;
      expect(auditRow).toEqual({
        audit_event_id: installSetting!.value,
        action: 'core.initialize',
        outcome: 'succeeded',
        workspace_id: null,
      });
      const revisions = inspectDb
        .prepare(
          `SELECT kind, instance_id, origin, target_generation, audit_event_id
           FROM config_revisions WHERE scope_kind = 'server'`
        )
        .all() as Array<{
        readonly kind: string;
        readonly instance_id: string;
        readonly origin: string;
        readonly target_generation: string;
        readonly audit_event_id: string;
      }>;
      expect(revisions.length).toBeGreaterThanOrEqual(14);
      for (const row of revisions) {
        expect(row.origin).toBe('shipped-defaults');
        expect(row.target_generation).toBe(deploymentId);
        expect(row.audit_event_id).toBe(installSetting!.value);
      }
    } finally {
      inspectDb.close();
    }

    // 2. Restart on the same root -> identical revisions survive without duplication or overwrite.
    const second = await startCore({ dataRoot });
    try {
      const openAiAfterRestart = ok(
        await second.call('config.read', {
          key: { scopeKind: 'server', ownerId: 'server', kind: 'provider', instanceId: 'openai' },
        })
      ) as { readonly currentRevisionId: string };
      const codexAfterRestart = ok(
        await second.call('config.read', {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'agent',
            instanceId: 'agent_codex_host',
          },
        })
      ) as { readonly currentRevisionId: string };
      expect(openAiAfterRestart.currentRevisionId).toBe(initialOpenAiRevisionId);
      expect(codexAfterRestart.currentRevisionId).toBe(initialCodexRevisionId);

      // 3. Intentionally remove agent_opencode_server through config.apply.
      const removeReqId = randomUUID();
      const removed = ok(
        await second.call(
          'config.apply',
          {
            requestId: removeReqId,
            key: {
              scopeKind: 'server',
              ownerId: 'server',
              kind: 'agent',
              instanceId: 'agent_opencode_server',
            },
            targetGeneration: deploymentId,
            expectedRevisionId: initialOpencodeRevisionId,
            text: null,
            remove: true,
            reason: 'Operator intentionally removed OpenCode Agent',
          },
          undefined,
          removeReqId
        )
      ) as { readonly removed: boolean };
      expect(removed.removed).toBe(true);
    } finally {
      expect(await second.stop()).toBe(0);
    }

    // 4. Restart again -> intentional removal MUST survive restart (never re-manufactured!).
    const third = await startCore({ dataRoot });
    try {
      const diagnostics = ok(await third.call('diagnostics.setup')) as {
        readonly agents: readonly { readonly id: string }[];
      };
      expect(diagnostics.agents.map((a) => a.id)).toContain('agent_codex_host');
      expect(diagnostics.agents.map((a) => a.id)).not.toContain('agent_opencode_server');

      const opencodeAfterRestart = ok(
        await third.call('config.read', {
          key: {
            scopeKind: 'server',
            ownerId: 'server',
            kind: 'agent',
            instanceId: 'agent_opencode_server',
          },
        })
      ) as { readonly selectedRevision: { readonly removed: boolean } | null };
      expect(opencodeAfterRestart.selectedRevision?.removed).toBe(true);
    } finally {
      expect(await third.stop()).toBe(0);
    }

    // 5. Stray legacy config/server.jsonc placed beside initialized S2 root is refused.
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(
      legacyMixedServerConfigPath(dataRoot),
      JSON.stringify({ schemaVersion: 1, mode: 'local' })
    );
    await expect(startCore({ dataRoot })).rejects.toThrow(
      /unconverted mixed config\/server\.jsonc/
    );
  }, 90_000);

  it('initializes verified shipped defaults on genuinely fresh server Core with operator boot.jsonc and zero legacy files', async () => {
    const dataRoot = join(await fixtureRoot(), 'fresh-server');
    mkdirSync(join(dataRoot, 'config'), { recursive: true });
    writeFileSync(
      bootConfigPath(dataRoot),
      JSON.stringify({
        schemaVersion: 1,
        mode: 'server',
      })
    );

    const serverCore = await startCore({
      dataRoot,
      mode: 'server',
      env: { BETTER_AUTH_SECRET: 's'.repeat(48) },
    });
    try {
      expect(existsSync(legacyMixedServerConfigPath(dataRoot))).toBe(false);
      expect(existsSync(join(dataRoot, 'config', 'gateway.jsonc'))).toBe(false);
    } finally {
      expect(await serverCore.stop()).toBe(0);
    }

    const deploymentId = readDataRootLayoutMarker(dataRoot).deploymentId;
    const db = new Database(coreDbPath(dataRoot), { readonly: true });
    try {
      const heads = db
        .prepare(
          `SELECT h.kind, h.instance_id, r.origin, r.target_generation
           FROM config_heads h
           JOIN config_revisions r
             ON r.scope_kind = h.scope_kind
            AND r.owner_id = h.owner_id
            AND r.kind = h.kind
            AND r.instance_id = h.instance_id
            AND r.revision_id = h.revision_id
           WHERE h.scope_kind = 'server'`
        )
        .all() as Array<{
        readonly kind: string;
        readonly instance_id: string;
        readonly origin: string;
        readonly target_generation: string;
      }>;
      const keys = new Set(heads.map((h) => `${h.kind}/${h.instance_id}`));
      expect(keys.has('server.runtime/default')).toBe(true);
      expect(keys.has('gateway/default')).toBe(true);
      expect(keys.has('model-presets/default')).toBe(true);
      expect(keys.has('model-catalog/default')).toBe(true);
      expect(keys.has('internal-roles/default')).toBe(true);
      expect(keys.has('provider/openai')).toBe(true);
      expect(keys.has('agent/agent_codex_host')).toBe(true);
      expect(keys.has('agent/agent_opencode_server')).toBe(true);
      expect([...keys].some((k) => k.includes('simulator'))).toBe(false);
      for (const h of heads) {
        expect(h.origin).toBe('shipped-defaults');
        expect(h.target_generation).toBe(deploymentId);
      }
    } finally {
      db.close();
    }
  }, 60_000);

  it('refuses invented Audit IDs, rolls back completely on interrupted initialization, refuses overwrite on existing roots, and leaves legacy roots untouched', async () => {
    const defaults = loadVerifiedShippedCoreDefaults(DEV_IMAGE);

    // 1. No invented Audit IDs: missing audit_events row fails closed before writing any head.
    const badAuditRoot = makeTempRoot('fresh-bad-audit');
    ensureLayout(badAuditRoot, {
      releaseWorkerImage: DEV_IMAGE,
      seedLegacyConfigTemplates: false,
    });
    const badCore = openCoreDbWithIntegrityCheck(badAuditRoot, {
      freshInitialization: true,
      releaseWorkerImage: DEV_IMAGE,
    });
    try {
      applyMigrations(badCore);
      const deploymentId = readDataRootLayoutMarker(badAuditRoot).deploymentId;
      expect(() =>
        controlStoreFor(badCore.sqlite).write((tx) => {
          initializeFreshCoreShippedDefaultsInTx(tx, {
            deploymentId,
            auditEventId: 'aud_0195f000-0000-7000-8000-000000000001',
            publishedAt: '2026-12-28T10:00:00.000Z',
            defaults,
          });
        })
      ).toThrow(/core\.initialize Audit event/);
      const counts = badCore.sqlite.prepare(`SELECT COUNT(*) AS count FROM config_heads`).get() as {
        readonly count: number;
      };
      expect(counts.count).toBe(0);
    } finally {
      badCore.sqlite.close();
    }

    // 2. Interrupted initialization rolls back Policy, Audit, and all S2 heads atomically (zero partial exposure).
    const interruptedRoot = makeTempRoot('fresh-interrupted');
    ensureLayout(interruptedRoot, {
      releaseWorkerImage: DEV_IMAGE,
      seedLegacyConfigTemplates: false,
    });
    const intCore = openCoreDbWithIntegrityCheck(interruptedRoot, {
      freshInitialization: true,
      releaseWorkerImage: DEV_IMAGE,
    });
    try {
      applyMigrations(intCore);
      const deploymentId = readDataRootLayoutMarker(interruptedRoot).deploymentId;
      intCore.sqlite.exec(
        `CREATE TRIGGER fail_fourth_head BEFORE INSERT ON config_heads
         WHEN NEW.kind = 'model-catalog'
         BEGIN SELECT RAISE(ABORT, 'simulated-interrupted-init'); END`
      );
      expect(() =>
        controlStoreFor(intCore.sqlite).write((tx) => {
          ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
          initializeFreshCoreShippedDefaultsInTx(tx, {
            deploymentId,
            auditEventId: requireInstallationAuditIdInTx(tx),
            publishedAt: '2026-12-28T10:00:00.000Z',
            defaults,
          });
        })
      ).toThrow(/simulated-interrupted-init/);
      for (const table of ['config_heads', 'config_revisions', 'policy_heads', 'audit_events']) {
        const row = intCore.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
          readonly count: number;
        };
        expect(row.count, `expected 0 rows in ${table} after interrupted init rollback`).toBe(0);
      }

      // Drop fault trigger and succeed cleanly; re-invoking on the now-initialized root MUST refuse!
      intCore.sqlite.exec(`DROP TRIGGER fail_fourth_head`);
      controlStoreFor(intCore.sqlite).write((tx) => {
        ensureInitialPolicyRevisionInTx(tx, { kind: 'server' });
        initializeFreshCoreShippedDefaultsInTx(tx, {
          deploymentId,
          auditEventId: requireInstallationAuditIdInTx(tx),
          publishedAt: '2026-12-28T10:00:00.000Z',
          defaults,
        });
      });
      expect(() =>
        controlStoreFor(intCore.sqlite).write((tx) => {
          initializeFreshCoreShippedDefaultsInTx(tx, {
            deploymentId,
            auditEventId: requireInstallationAuditIdInTx(tx),
            publishedAt: '2026-12-28T10:05:00.000Z',
            defaults,
          });
        })
      ).toThrow(/existing configuration history/);
    } finally {
      intCore.sqlite.close();
    }

    // 3. Unchanged legacy predecessor root: prepareDatabases with config/server.jsonc present
    //    initializes Policy only and leaves S2 config_heads untouched (0 rows).
    const legacyRoot = makeTempRoot('legacy-predecessor');
    ensureLayout(legacyRoot, { releaseWorkerImage: DEV_IMAGE, seedLegacyConfigTemplates: true });
    expect(existsSync(legacyMixedServerConfigPath(legacyRoot))).toBe(true);
    await prepareDatabases(legacyRoot, {
      freshInitialization: true,
      releaseWorkerImage: DEV_IMAGE,
    });
    const legacyDb = new Database(coreDbPath(legacyRoot), { readonly: true });
    try {
      const heads = legacyDb
        .prepare(`SELECT COUNT(*) AS count FROM config_heads WHERE scope_kind = 'server'`)
        .get() as { readonly count: number };
      expect(heads.count).toBe(0);
    } finally {
      legacyDb.close();
    }
  });
});
