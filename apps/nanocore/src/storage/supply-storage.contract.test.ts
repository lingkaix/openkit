import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createServerMcpOperationImplementations } from '../capability/server-mcp-operations.js';
import { createCatalogOperationImplementations } from '../catalog/catalog-operations.js';
import { computeConnectorProposalDigest } from '../catalog/connector-compiler.js';
import { readSupplyPolicy } from '../catalog/connector-review.js';
import * as resourceCatalog from '../catalog/resource-catalog.js';
import {
  supplyCatalogConfigKey,
  supplyCatalogKindDescriptor,
} from '../catalog/supply-catalog-sql.js';
import {
  createServerMcpOffMain,
  disableOrRemoveConnectorOffMain,
  findConnectorSelectReplayOffMain,
  readServerCatalogOffMain,
  readWorkspaceCatalogOffMain,
  removeServerMcpOffMain,
  selectConnectorOffMain,
  stageConnectorOffMain,
  supplyStorageOperations,
  updateServerMcpBindingOffMain,
} from '../catalog/supply-storage.js';
import type { ConfigSqlHandle } from '../config/config-spine-contract.js';
import { initializeConfigRevisionInTx } from '../config/config-spine-sql.js';
import { importArtifact } from '../files/artifacts.js';
import { workspaceHistory } from '../history/work-history.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from './core-write-entry.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  createStorageFixture,
  initializeFixturePolicy,
  type StorageFixture,
} from './test-support/storage-fixture.js';
import { coreTarget, workspaceTarget } from './workspace-target.js';

const TIME = '2026-12-22T00:00:00.000Z';

function skillTree(name: string, body: string) {
  return [
    {
      kind: 'file' as const,
      path: 'SKILL.md',
      contentBase64: Buffer.from(
        `---\nname: ${name}\ndescription: Test skill\n---\n${body}\n`
      ).toString('base64'),
    },
  ];
}

function pluginTree(pluginName: string, skillBody: string) {
  const manifest = JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: pluginName,
    version: '1.0.0',
    description: 'Supply contract plugin',
  });
  return [
    {
      kind: 'file' as const,
      path: 'plugin.json',
      contentBase64: Buffer.from(manifest, 'utf8').toString('base64'),
    },
    {
      kind: 'file' as const,
      path: 'skills/helper/SKILL.md',
      contentBase64: Buffer.from(
        `---\nname: helper\ndescription: Plugin skill\n---\n${skillBody}\n`,
        'utf8'
      ).toString('base64'),
    },
  ];
}

function seedCanonicalUsers(fixture: StorageFixture, userIds: readonly string[]) {
  for (const userId of userIds) {
    fixture.core
      .prepare(
        `INSERT OR IGNORE INTO users (id, display_name, email, email_verified, kind, status, created_at, updated_at)
         VALUES (?, ?, ?, 1, 'human', 'active', ?, ?)`
      )
      .run(userId, userId, `${userId}@example.test`, 1_766_361_600_000, 1_766_361_600_000);
  }
}

function makeContext(
  workspaceId: string,
  userId: string,
  isDeploymentAdministrator = false
): AdmittedOperationContext {
  const actor: Actor = {
    kind: 'local',
    userId,
  };
  return {
    kind: 'public',
    modelRole: null,
    actor,
    actorRef: { kind: 'user', id: userId },
    caller: { kind: 'user', userId, isDeploymentAdministrator },
    scope: { kind: 'workspace', workspaceId },
  };
}

function makeRuntimeConfigStub(matches = true) {
  let reloads = 0;
  return {
    get reloads() {
      return reloads;
    },
    current: () => ({ version: 1 }) as never,
    reload: async () => {
      reloads += 1;
      return { status: 'applied' as const };
    },
    matchesWorkspaceMcpEntry: () => matches,
  };
}

describe('Supply storage and composition contract', () => {
  const fixtures: StorageFixture[] = [];

  afterEach(async () => {
    while (fixtures.length > 0) {
      await fixtures.pop()!.close();
    }
  });

  function setup(memberCount = 2) {
    const members = Array.from({ length: memberCount }, () => allocateEntityId('usr'));
    const fixture = createStorageFixture(members);
    fixtures.push(fixture);
    seedCanonicalUsers(fixture, members);
    const runtimeConfig = makeRuntimeConfigStub(true);
    const ops = createCatalogOperationImplementations({
      dataRoot: fixture.dataRoot,
      runtimeConfig: runtimeConfig as never,
    });
    return { fixture, members, ops, runtimeConfig };
  }

  async function runAs<T>(
    fixture: StorageFixture,
    userId: string,
    fn: (context: AdmittedOperationContext) => Promise<T> | T
  ): Promise<T> {
    const context = makeContext(fixture.workspaceId, userId);
    return withWorkerWorkspaceMembership(
      { dataRoot: fixture.dataRoot },
      {
        mode: 'workspace',
        workspaceId: fixture.workspaceId,
        actor: { kind: 'local', userId },
        memberUserIds: [userId],
      },
      () => fn(context)
    );
  }

  it('supports Skill import, replay, idempotency conflict, cross-user refusal, select, pin, remove, and purge with retention checks', async () => {
    const { fixture, members, ops } = setup(2);
    const [ownerId, memberId] = members as [string, string];
    const outsiderId = allocateEntityId('usr');
    seedCanonicalUsers(fixture, [outsiderId]);

    const importReqId = randomUUID();
    const v1Tree = skillTree('lint-helper', 'Version one body.');
    const imported1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: importReqId,
          expectedRevision: 0,
          displayName: 'Lint Helper',
          activate: true,
          tree: v1Tree,
        },
        ctx
      )
    );
    expect(imported1.entry.id).toBe('lint-helper');
    expect(imported1.revision).toBe(1);
    expect(imported1.version.contentState).toBe('retained');

    // Exact replay returns same version without advancing catalog revision.
    const replayed1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: importReqId,
          expectedRevision: 0,
          displayName: 'Lint Helper',
          activate: true,
          tree: v1Tree,
        },
        ctx
      )
    );
    expect(replayed1.revision).toBe(1);
    expect(replayed1.version.digest).toBe(imported1.version.digest);

    // Same requestId with different input refuses 409 idempotency_key_conflict.
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-import'](
          {
            workspaceId: fixture.workspaceId,
            requestId: importReqId,
            expectedRevision: 0,
            displayName: 'Lint Helper',
            activate: false,
            tree: v1Tree,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Same requestId by another Workspace member refuses 409 idempotency_key_conflict (never discloses owner import).
    await expect(
      runAs(fixture, memberId, (ctx) =>
        ops['catalog.skill-import'](
          {
            workspaceId: fixture.workspaceId,
            requestId: importReqId,
            expectedRevision: 0,
            displayName: 'Lint Helper',
            activate: true,
            tree: v1Tree,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Non-member is refused at the worker authorization boundary.
    await expect(
      runAs(fixture, outsiderId, (ctx) =>
        ops['catalog.skill-import'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 1,
            displayName: 'Outsider Skill',
            activate: true,
            tree: v1Tree,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'workspace_access_denied', status: 403 });

    // Import v2 and verify content read & diff.
    const v2Tree = skillTree('lint-helper', 'Version two body.');
    const imported2 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          displayName: 'Lint Helper',
          activate: true,
          tree: v2Tree,
        },
        ctx
      )
    );
    expect(imported2.revision).toBe(2);
    expect(imported2.version.digest).not.toBe(imported1.version.digest);

    const diff = await ops['catalog.skill-diff'](
      {
        workspaceId: fixture.workspaceId,
        skillId: 'lint-helper',
        baseDigest: imported1.version.digest,
        candidateDigest: imported2.version.digest,
      },
      makeContext(fixture.workspaceId, ownerId)
    );
    expect(diff.changes.some((change) => change.path === 'SKILL.md')).toBe(true);

    // Pin v1 and verify pinAuditRef references the durably committed preceding admission Audit.
    const pinReqId = randomUUID();
    const pinned = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-pin'](
        {
          workspaceId: fixture.workspaceId,
          requestId: pinReqId,
          expectedRevision: 2,
          skillId: 'lint-helper',
          digest: imported1.version.digest,
          expectedPinDigest: null,
        },
        ctx
      )
    );
    expect(pinned.revision).toBe(3);

    const summaryAfterPin = await ops['catalog.read'](
      { workspaceId: fixture.workspaceId },
      makeContext(fixture.workspaceId, ownerId)
    );
    const skillSummary = summaryAfterPin.skills.find((item) => item.id === 'lint-helper');
    expect(skillSummary?.pinDigest).toBe(imported1.version.digest);
    expect(skillSummary?.pinAuditRef).toBeTruthy();

    const audits = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    expect(
      audits.some(
        (event) =>
          event.id === skillSummary?.pinAuditRef &&
          event.action === 'catalog.skill-pin.admit' &&
          event.requestId === pinReqId
      )
    ).toBe(true);
    expect(
      audits.some((event) => event.action === 'catalog.skill-pin' && event.requestId === pinReqId)
    ).toBe(true);

    // Purge while pinned refuses 409 resource_retained.
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-purge'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 3,
            skillId: 'lint-helper',
            digest: imported1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'resource_retained', status: 409 });

    // Unpin v1.
    const unpinned = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-pin'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 3,
          skillId: 'lint-helper',
          digest: null,
          expectedPinDigest: imported1.version.digest,
        },
        ctx
      )
    );
    expect(unpinned.revision).toBe(4);

    // Unexpired evidence bundle referencing v1 blocks purge with 409 resource_retained.
    const bundleId = `evb_${randomUUID()}`;
    fixture.workspace
      .prepare(
        `INSERT INTO evidence_bundles (
           schema_version, evidence_bundle_id, workspace_id, thread_id, goal_id, turn_id, launch_id,
           backend_type, source_kind, summary, raw_evidence_refs_json, redacted_evidence_refs_json,
           content_digests_json, retention_class, sensitivity_class, import_status,
           required_features_json, created_at
         ) VALUES (1, ?, ?, NULL, NULL, NULL, NULL, NULL, 'manual', 'Retained proof', '[]', '[]', ?, 'turn-evidence', 'product-safe', 'verified', '[]', ?)`
      )
      .run(bundleId, fixture.workspaceId, JSON.stringify([imported1.version.digest]), TIME);

    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-purge'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 4,
            skillId: 'lint-helper',
            digest: imported1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'resource_retained', status: 409 });

    // Expiring the governed evidence bundle unblocks purge.
    fixture.workspace
      .prepare(`UPDATE evidence_bundles SET import_status = 'expired' WHERE evidence_bundle_id = ?`)
      .run(bundleId);

    // Purge v1 succeeds and marks contentState = purged.
    const purged = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-purge'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 4,
          skillId: 'lint-helper',
          digest: imported1.version.digest,
        },
        ctx
      )
    );
    expect(purged.revision).toBe(5);
    await expect(
      ops['catalog.skill-content-read'](
        {
          workspaceId: fixture.workspaceId,
          skillId: 'lint-helper',
          digest: imported1.version.digest,
          path: 'SKILL.md',
        },
        makeContext(fixture.workspaceId, ownerId)
      )
    ).rejects.toThrow(OperationError);

    // Remove blocks future selection.
    const removed = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-remove'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 5,
          skillId: 'lint-helper',
        },
        ctx
      )
    );
    expect(removed.revision).toBe(6);
  });

  it('supports Skill candidate submission (inline and Artifact-origin), withdrawal, and promotion with real audit refs', async () => {
    const { fixture, members, ops } = setup(2);
    const [ownerId, memberId] = members as [string, string];

    const v1Tree = skillTree('review-skill', 'Base version.');
    const imported = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Review Skill',
          activate: true,
          tree: v1Tree,
        },
        ctx
      )
    );

    // Member submits an inline candidate.
    const submitReqId = randomUUID();
    const v2Tree = skillTree('review-skill', 'Candidate version.');
    const submitted = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-submit'](
        {
          workspaceId: fixture.workspaceId,
          requestId: submitReqId,
          expectedRevision: 1,
          skillId: 'review-skill',
          baseDigest: imported.version.digest,
          summary: 'Improve review prompt',
          tree: v2Tree,
        },
        ctx
      )
    );
    expect(submitted.candidate.id).toMatch(/^cand_/);
    expect(submitted.candidate.disposition).toBe('proposed');
    expect(submitted.revision).toBe(2);

    // Replay returns the exact same candidateId.
    const replayedSubmit = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-submit'](
        {
          workspaceId: fixture.workspaceId,
          requestId: submitReqId,
          expectedRevision: 1,
          skillId: 'review-skill',
          baseDigest: imported.version.digest,
          summary: 'Improve review prompt',
          tree: v2Tree,
        },
        ctx
      )
    );
    expect(replayedSubmit.candidate.id).toBe(submitted.candidate.id);

    // Owner promotes the candidate and gets a real stored auditRef.
    const decideReqId = randomUUID();
    const decided = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-candidate-decide'](
        {
          workspaceId: fixture.workspaceId,
          requestId: decideReqId,
          expectedRevision: 2,
          candidateId: submitted.candidate.id,
          decision: 'promoted',
          expectedCurrentDigest: imported.version.digest,
        },
        ctx
      )
    );
    expect(decided.revision).toBe(3);

    const summary = await ops['catalog.read'](
      { workspaceId: fixture.workspaceId },
      makeContext(fixture.workspaceId, ownerId)
    );
    const promoted = summary.candidates.find((c) => c.id === submitted.candidate.id);
    expect(promoted?.disposition).toBe('promoted');
    expect(promoted?.decision?.actor).toEqual({ kind: 'user', id: ownerId });
    expect(promoted?.decision?.auditRef).toBeTruthy();

    const audits = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    expect(
      audits.some(
        (event) =>
          event.id === promoted?.decision?.auditRef &&
          event.action === 'catalog.skill-candidate-decide.admit' &&
          event.requestId === decideReqId
      )
    ).toBe(true);
    expect(
      audits.some(
        (event) =>
          event.action === 'catalog.skill-candidate-decide' && event.requestId === decideReqId
      )
    ).toBe(true);

    // Artifact-origin candidate submission reads exact verified retained JSON Artifact off Main.
    const v3Tree = skillTree('review-skill', 'Artifact candidate version.');
    const artifactBody = Buffer.from(JSON.stringify(v3Tree), 'utf8');
    const artifactDigest = `sha256:${createHash('sha256').update(artifactBody).digest('hex')}`;
    const stagingPath = join(
      fixture.dataRoot,
      'workspaces',
      '.staging',
      `art-${randomUUID()}.json`
    );
    mkdirSync(dirname(stagingPath), { recursive: true });
    writeFileSync(stagingPath, artifactBody);

    const artifact = await importArtifact(
      workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
        kind: 'user',
        userId: memberId,
        isDeploymentAdministrator: false,
      }),
      {
        actor: { kind: 'user', id: memberId },
        requestId: randomUUID(),
        title: 'review-skill-candidate.json',
        mediaType: 'application/json',
        byteLength: artifactBody.byteLength,
        contentDigest: artifactDigest,
        payloadPath: stagingPath,
      }
    );

    const artifactSubmitted = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-submit'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 3,
          skillId: 'review-skill',
          baseDigest: submitted.candidate.candidateDigest,
          summary: 'From verified Artifact',
          artifact: {
            artifactId: artifact.artifactId,
            version: artifact.artifactVersion,
            contentDigest: artifactDigest,
          },
        },
        ctx
      )
    );
    expect(artifactSubmitted.candidate.disposition).toBe('proposed');
    expect(artifactSubmitted.revision).toBe(4);

    // Submitter withdraws their own candidate.
    const withdrawn = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-withdraw'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 4,
          candidateId: artifactSubmitted.candidate.id,
        },
        ctx
      )
    );
    expect(withdrawn.revision).toBe(5);
  });

  it('supports Workspace MCP lifecycle and Agent Plugin import with Workspace audit events', async () => {
    const { fixture, members, ops } = setup(1);
    const [ownerId] = members as [string];

    const createdMcp = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Docs MCP',
          allowedTools: ['search_docs'],
          declaration: {
            kind: 'http',
            endpoint: 'https://mcp.example.test/v1',
          },
        },
        ctx
      )
    );
    expect(createdMcp.entry.id).toBe('docs-mcp');
    expect(createdMcp.revision).toBe(1);

    const stagedMcp = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-stage-version'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          mcpId: 'docs-mcp',
          displayName: 'Docs MCP',
          allowedTools: ['search_docs', 'read_doc'],
          declaration: {
            kind: 'http',
            endpoint: 'https://mcp.example.test/v2',
          },
        },
        ctx
      )
    );
    expect(stagedMcp.revision).toBe(2);
    expect(stagedMcp.versionDigest).not.toBe(createdMcp.versionDigest);

    const selectedMcp = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-select'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 2,
          mcpId: 'docs-mcp',
          digest: stagedMcp.versionDigest,
          expectedCurrentDigest: createdMcp.versionDigest,
        },
        ctx
      )
    );
    expect(selectedMcp.revision).toBe(3);

    const boundMcp = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-binding'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 3,
          mcpId: 'docs-mcp',
          allowedTools: ['search_docs', 'read_doc'],
          bindingRevision: createdMcp.entry.bindingRevision,
          enabled: true,
          schemaPolicy: 'tracking',
          timeoutMs: 30_000,
        },
        ctx
      )
    );
    expect(boundMcp.revision).toBe(4);

    const removedMcp = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-remove'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 4,
          mcpId: 'docs-mcp',
        },
        ctx
      )
    );
    expect(removedMcp.revision).toBe(5);

    const importedPlugin = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.plugin-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 5,
          install: true,
          tree: pluginTree('sample-plugin', 'Plugin supplied skill.'),
        },
        ctx
      )
    );
    expect(importedPlugin.entry.id).toBe('sample-plugin');
    expect(importedPlugin.revision).toBe(6);

    const listedPlugins = await ops['catalog.plugin-list'](
      { workspaceId: fixture.workspaceId },
      makeContext(fixture.workspaceId, ownerId)
    );
    expect(listedPlugins.items.some((item) => item.id === 'sample-plugin')).toBe(true);

    const audits = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    const actions = new Set(audits.map((event) => event.action));
    expect(actions.has('catalog.mcp-create')).toBe(true);
    expect(actions.has('catalog.mcp-stage-version')).toBe(true);
    expect(actions.has('catalog.mcp-select')).toBe(true);
    expect(actions.has('catalog.mcp-binding')).toBe(true);
    expect(actions.has('catalog.mcp-remove')).toBe(true);
    expect(actions.has('catalog.plugin-import')).toBe(true);
  });

  it('refuses Skill purge when a corrupt AEP snapshot directory prevents retention proof', async () => {
    const { fixture, members, ops } = setup(1);
    const [ownerId] = members as [string];

    const v1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Fail Closed Skill',
          activate: false,
          tree: skillTree('fail-closed-skill', 'v1'),
        },
        ctx
      )
    );

    const corruptPath = join(
      fixture.dataRoot,
      'workspaces',
      fixture.workspaceId,
      'runtime',
      'launches',
      'launch_corrupt',
      'aep-snapshots',
      'snap_bad.json'
    );
    mkdirSync(dirname(corruptPath), { recursive: true });
    writeFileSync(
      corruptPath,
      JSON.stringify(writeRetainedV1({ snapshotId: 'snap_bad', broken: true }))
    );

    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-purge'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 1,
            skillId: v1.entry.id,
            digest: v1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('commits pin admission Audit before file publication and preserves recovery_required on completion interruption (A1)', async () => {
    const { fixture, members, ops } = setup(1);
    const [ownerId] = members as [string];

    const v1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Pin Safety Skill',
          activate: true,
          tree: skillTree('pin-safety-skill', 'v1 body'),
        },
        ctx
      )
    );

    // Blocking the admission Audit refuses before touching catalog.json.
    fixture.workspace.exec(
      `CREATE TRIGGER fail_pin_admit BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.skill-pin.admit'
       BEGIN SELECT RAISE(ABORT, 'admit_blocked'); END;`
    );
    const blockedReqId = randomUUID();
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-pin'](
          {
            workspaceId: fixture.workspaceId,
            requestId: blockedReqId,
            expectedRevision: 1,
            skillId: v1.entry.id,
            digest: v1.version.digest,
            expectedPinDigest: null,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    const beforeRecovery = await ops['catalog.read'](
      { workspaceId: fixture.workspaceId },
      makeContext(fixture.workspaceId, ownerId)
    );
    expect(beforeRecovery.revision).toBe(1);
    expect(beforeRecovery.skills[0]?.pinDigest).toBeNull();
    expect(beforeRecovery.skills[0]?.pinAuditRef).toBeUndefined();

    // Clearing the admission fault lets the clean request succeed.
    fixture.workspace.exec('DROP TRIGGER fail_pin_admit;');
    const pin1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-pin'](
        {
          workspaceId: fixture.workspaceId,
          requestId: blockedReqId,
          expectedRevision: 1,
          skillId: v1.entry.id,
          digest: v1.version.digest,
          expectedPinDigest: null,
        },
        ctx
      )
    );
    expect(pin1.revision).toBe(2);

    // Now block only the completion Audit after Commit 1 durably admitted the second pin.
    const v2 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 2,
          displayName: 'Pin Safety Skill',
          activate: false,
          tree: skillTree('pin-safety-skill', 'v2 body'),
        },
        ctx
      )
    );
    fixture.workspace.exec(
      `CREATE TRIGGER fail_pin_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.skill-pin'
       BEGIN SELECT RAISE(ABORT, 'complete_blocked'); END;`
    );
    const interruptedPinReqId = randomUUID();
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-pin'](
          {
            workspaceId: fixture.workspaceId,
            requestId: interruptedPinReqId,
            expectedRevision: 3,
            skillId: v1.entry.id,
            digest: v2.version.digest,
            expectedPinDigest: v1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Public catalog.read refuses unconfirmed publication state (A-STO-12 / A-FLT-63), while
    // explicit offline file inspection confirms the on-disk pinAuditRef points to the committed
    // admission Audit row.
    await expect(
      ops['catalog.read'](
        { workspaceId: fixture.workspaceId },
        makeContext(fixture.workspaceId, ownerId)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    const afterFaultDisk = resourceCatalog.loadWorkspaceResourceCatalog(
      fixture.dataRoot,
      fixture.workspaceId
    );
    expect(afterFaultDisk.revision).toBe(4);
    const pinnedSkill = afterFaultDisk.skills.pins.find((item) => item.entryId === v1.entry.id);
    expect(pinnedSkill?.digest).toBe(v2.version.digest);
    expect(pinnedSkill?.pinAuditRef).toBeTruthy();

    const audits = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    expect(
      audits.some(
        (event) =>
          event.id === pinnedSkill?.pinAuditRef &&
          event.action === 'catalog.skill-pin.admit' &&
          event.requestId === interruptedPinReqId
      )
    ).toBe(true);
    expect(
      audits.some(
        (event) => event.action === 'catalog.skill-pin' && event.requestId === interruptedPinReqId
      )
    ).toBe(false);

    // Clearing the fault and retrying the exact same request preserves recovery_required (never conflict).
    fixture.workspace.exec('DROP TRIGGER fail_pin_complete;');
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-pin'](
          {
            workspaceId: fixture.workspaceId,
            requestId: interruptedPinReqId,
            expectedRevision: 3,
            skillId: v1.entry.id,
            digest: v2.version.digest,
            expectedPinDigest: v1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    await expect(
      ops['catalog.read'](
        { workspaceId: fixture.workspaceId },
        makeContext(fixture.workspaceId, ownerId)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(
      resourceCatalog.loadWorkspaceResourceCatalog(fixture.dataRoot, fixture.workspaceId).revision
    ).toBe(4);
  });

  it('commits purge and candidate-decision admission Audits before file effects and preserves recovery_required on interruption (A1)', async () => {
    const { fixture, members, ops } = setup(2);
    const [ownerId, memberId] = members as [string, string];

    const v1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Purge Safety Skill',
          activate: false,
          tree: skillTree('purge-safety-skill', 'v1 disposable'),
        },
        ctx
      )
    );

    // Block only the purge completion Audit after Commit 1 durably admits deletion.
    fixture.workspace.exec(
      `CREATE TRIGGER fail_purge_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.skill-purge'
       BEGIN SELECT RAISE(ABORT, 'purge_complete_blocked'); END;`
    );
    const interruptedPurgeReqId = randomUUID();
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-purge'](
          {
            workspaceId: fixture.workspaceId,
            requestId: interruptedPurgeReqId,
            expectedRevision: 1,
            skillId: v1.entry.id,
            digest: v1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    const auditsAfterPurge = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    expect(
      auditsAfterPurge.some(
        (event) =>
          event.action === 'catalog.skill-purge.admit' && event.requestId === interruptedPurgeReqId
      )
    ).toBe(true);
    expect(
      auditsAfterPurge.some(
        (event) =>
          event.action === 'catalog.skill-purge' && event.requestId === interruptedPurgeReqId
      )
    ).toBe(false);

    // Clearing the fault and retrying exact purge preserves recovery_required (never conflict).
    fixture.workspace.exec('DROP TRIGGER fail_purge_complete;');
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-purge'](
          {
            workspaceId: fixture.workspaceId,
            requestId: interruptedPurgeReqId,
            expectedRevision: 1,
            skillId: v1.entry.id,
            digest: v1.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Writing a new command onto the unconfirmed target refuses recovery_required before mutating.
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-import'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 2,
            displayName: 'Purge Safety Skill',
            activate: true,
            tree: skillTree('purge-safety-skill', 'v2 blocked by unconfirmed target'),
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Candidate decision interruption on an independent healthy Skill: decision.auditRef points
    // to committed admission Audit and retry stays recovery_required.
    const v2 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 2,
          displayName: 'Candidate Safety Skill',
          activate: true,
          tree: skillTree('candidate-safety-skill', 'v2 active'),
        },
        ctx
      )
    );
    const candidate = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-submit'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 3,
          skillId: v2.entry.id,
          baseDigest: v2.version.digest,
          summary: 'Propose v3',
          tree: skillTree('candidate-safety-skill', 'v3 candidate'),
        },
        ctx
      )
    );
    fixture.workspace.exec(
      `CREATE TRIGGER fail_decide_complete BEFORE INSERT ON audit_events
       WHEN NEW.action = 'catalog.skill-candidate-decide'
       BEGIN SELECT RAISE(ABORT, 'decide_complete_blocked'); END;`
    );
    const interruptedDecideReqId = randomUUID();
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-candidate-decide'](
          {
            workspaceId: fixture.workspaceId,
            requestId: interruptedDecideReqId,
            expectedRevision: 4,
            candidateId: candidate.candidate.id,
            decision: 'promoted',
            expectedCurrentDigest: v2.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Public catalog.read refuses unconfirmed decision state, while explicit disk inspection
    // confirms decision.auditRef points to the committed admission Audit row.
    await expect(
      ops['catalog.read'](
        { workspaceId: fixture.workspaceId },
        makeContext(fixture.workspaceId, ownerId)
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    const summaryDisk = resourceCatalog.loadWorkspaceResourceCatalog(
      fixture.dataRoot,
      fixture.workspaceId
    );
    const decidedCandidate = summaryDisk.skills.candidates.find(
      (c) => c.id === candidate.candidate.id
    );
    expect(decidedCandidate?.disposition).toBe('promoted');
    expect(decidedCandidate?.decision?.auditRef).toBeTruthy();

    const auditsAfterDecide = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    expect(
      auditsAfterDecide.some(
        (event) =>
          event.id === decidedCandidate?.decision?.auditRef &&
          event.action === 'catalog.skill-candidate-decide.admit' &&
          event.requestId === interruptedDecideReqId
      )
    ).toBe(true);

    fixture.workspace.exec('DROP TRIGGER fail_decide_complete;');
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-candidate-decide'](
          {
            workspaceId: fixture.workspaceId,
            requestId: interruptedDecideReqId,
            expectedRevision: 4,
            candidateId: candidate.candidate.id,
            decision: 'promoted',
            expectedCurrentDigest: v2.version.digest,
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
  });

  it('enforces receipts, distinct create/stage identities, key conflicts, and zero extra reload on Workspace MCP and Plugin repeats (A2)', async () => {
    const { fixture, members, ops, runtimeConfig } = setup(1);
    const [ownerId] = members as [string];

    const sharedReqId = randomUUID();
    const mcpCreateInput = {
      workspaceId: fixture.workspaceId,
      requestId: sharedReqId,
      expectedRevision: 0,
      displayName: 'Docs MCP',
      allowedTools: ['search_docs'],
      declaration: { kind: 'http' as const, endpoint: 'https://mcp.example.test/v1' },
    };
    const created = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-create'](mcpCreateInput, ctx)
    );
    expect(created.revision).toBe(1);
    expect(runtimeConfig.reloads).toBe(1);

    // Repeating the identical MCP create replays revision 1 without rerunning activation.
    const replayedCreate = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-create'](mcpCreateInput, ctx)
    );
    expect(replayedCreate.revision).toBe(1);
    expect(replayedCreate.entry.id).toBe(created.entry.id);
    expect(replayedCreate.versionDigest).toBe(created.versionDigest);
    expect(runtimeConfig.reloads).toBe(1);

    // Reusing the same requestId with a different displayName and base revision refuses idempotency_key_conflict.
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.mcp-create'](
          {
            ...mcpCreateInput,
            expectedRevision: 1,
            displayName: 'Different MCP',
          },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Reusing the same requestId on catalog.mcp-stage-version uses a distinct command identity.
    const stageInput = {
      workspaceId: fixture.workspaceId,
      requestId: sharedReqId,
      expectedRevision: 1,
      mcpId: 'docs-mcp',
      displayName: 'Docs MCP',
      allowedTools: ['search_docs', 'read_doc'],
      declaration: { kind: 'http' as const, endpoint: 'https://mcp.example.test/v2' },
    };
    const staged = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-stage-version'](stageInput, ctx)
    );
    expect(staged.revision).toBe(2);
    expect(runtimeConfig.reloads).toBe(2);

    const replayedStage = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-stage-version'](stageInput, ctx)
    );
    expect(replayedStage.revision).toBe(2);
    expect(replayedStage.versionDigest).toBe(staged.versionDigest);
    expect(runtimeConfig.reloads).toBe(2);

    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.mcp-stage-version']({ ...stageInput, displayName: 'Changed Stage' }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Select, binding, remove, and plugin import also replay without extra reload and refuse changed reuse.
    const selectInput = {
      workspaceId: fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 2,
      mcpId: 'docs-mcp',
      digest: staged.versionDigest,
      expectedCurrentDigest: created.versionDigest,
    };
    const selected = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-select'](selectInput, ctx)
    );
    expect(selected.revision).toBe(3);
    expect(runtimeConfig.reloads).toBe(3);
    expect(
      (await runAs(fixture, ownerId, (ctx) => ops['catalog.mcp-select'](selectInput, ctx))).revision
    ).toBe(3);
    expect(runtimeConfig.reloads).toBe(3);
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.mcp-select']({ ...selectInput, digest: created.versionDigest }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    const bindingInput = {
      workspaceId: fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 3,
      mcpId: 'docs-mcp',
      allowedTools: ['search_docs', 'read_doc'],
      bindingRevision: created.entry.bindingRevision,
      enabled: true,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 30_000,
    };
    const bound = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-binding'](bindingInput, ctx)
    );
    expect(bound.revision).toBe(4);
    expect(runtimeConfig.reloads).toBe(4);
    expect(
      (await runAs(fixture, ownerId, (ctx) => ops['catalog.mcp-binding'](bindingInput, ctx)))
        .revision
    ).toBe(4);
    expect(runtimeConfig.reloads).toBe(4);
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.mcp-binding']({ ...bindingInput, timeoutMs: 15_000 }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    const removeInput = {
      workspaceId: fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 4,
      mcpId: 'docs-mcp',
    };
    const removed = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.mcp-remove'](removeInput, ctx)
    );
    expect(removed.revision).toBe(5);
    expect(runtimeConfig.reloads).toBe(5);
    expect(
      (await runAs(fixture, ownerId, (ctx) => ops['catalog.mcp-remove'](removeInput, ctx))).revision
    ).toBe(5);
    expect(runtimeConfig.reloads).toBe(5);
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.mcp-remove']({ ...removeInput, expectedRevision: 5 }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    const pluginWithDiagnosticTree = [
      ...pluginTree('replay-plugin', 'Plugin replay skill.'),
      {
        kind: 'file' as const,
        path: 'mcp.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
            mcpServers: {
              legacyStdio: { type: 'stdio', command: 'node' },
            },
          }),
          'utf8'
        ).toString('base64'),
      },
    ];
    const pluginInput = {
      workspaceId: fixture.workspaceId,
      requestId: randomUUID(),
      expectedRevision: 5,
      install: true,
      tree: pluginWithDiagnosticTree,
    };
    const importedPlugin = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.plugin-import'](pluginInput, ctx)
    );
    expect(importedPlugin.revision).toBe(6);
    expect(importedPlugin.diagnostics).toHaveLength(1);
    expect(runtimeConfig.reloads).toBe(6);

    const replayedPlugin = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.plugin-import'](pluginInput, ctx)
    );
    expect(replayedPlugin.revision).toBe(6);
    expect(replayedPlugin.entry.id).toBe(importedPlugin.entry.id);
    expect(replayedPlugin.versionDigest).toBe(importedPlugin.versionDigest);
    expect(replayedPlugin.diagnostics).toEqual(importedPlugin.diagnostics);
    expect(runtimeConfig.reloads).toBe(6);

    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.plugin-import']({ ...pluginInput, install: false }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
  });

  it('replays matching Skill commands and refuses changed or unprovable keys after 7-day receipt expiry (A3)', async () => {
    const { fixture, members, ops, runtimeConfig } = setup(1);
    const [ownerId] = members as [string];

    const importReqId = randomUUID();
    const v1Tree = skillTree('expiry-skill', 'v1 durable body');
    const importInput = {
      workspaceId: fixture.workspaceId,
      requestId: importReqId,
      expectedRevision: 0,
      displayName: 'Expiry Skill',
      activate: true,
      tree: v1Tree,
    };
    const v1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](importInput, ctx)
    );
    expect(v1.revision).toBe(1);

    const audits = await listWorkspaceAuditEvents(
      fixture.dataRoot,
      fixture.workspaceId,
      CORE_CALLER
    );
    const imported = audits.filter((event) => event.requestId === importReqId);
    const admission = imported.find((event) => event.action === 'catalog.skill-import.admit');
    const completion = imported.find((event) => event.action === 'catalog.skill-import');
    const digest = completion?.supplyPublication?.commandInputDigest;
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(admission?.summary).toBe(
      `Admitted catalog.skill-import. [input=${digest?.slice('sha256:'.length)}]`
    );
    expect(completion?.summary).toBe('Imported Skill version.');

    // Advance the catalog to revision 2 so replay cannot rely on current catalog revision.
    const v2 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          displayName: 'Expiry Skill',
          activate: true,
          tree: skillTree('expiry-skill', 'v2 newer body'),
        },
        ctx
      )
    );
    expect(v2.revision).toBe(2);
    const reloadsBeforeExpiry = runtimeConfig.reloads;

    // Age ONLY the idempotency_requests receipt past the 7-day window.
    fixture.workspace
      .prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      )
      .run(importReqId);

    // Identical input replays the original revision 1 result from retained evidence.
    const replayedAfterExpiry = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](importInput, ctx)
    );
    expect(replayedAfterExpiry.revision).toBe(1);
    expect(replayedAfterExpiry.entry.id).toBe(v1.entry.id);
    expect(replayedAfterExpiry.version.digest).toBe(v1.version.digest);
    expect(runtimeConfig.reloads).toBe(reloadsBeforeExpiry);

    // Changed input on the expired completed key refuses idempotency_key_conflict (never recovery_required).
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-import']({ ...importInput, activate: false }, ctx)
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // A completed Audit without publication evidence refuses idempotency_key_conflict after receipt expiry.
    const selectReqId = randomUUID();
    const selectInput = {
      workspaceId: fixture.workspaceId,
      requestId: selectReqId,
      expectedRevision: 2,
      skillId: v1.entry.id,
      digest: v1.version.digest,
      expectedCurrentDigest: v2.version.digest,
    };
    const selected = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-select'](selectInput, ctx)
    );
    expect(selected.revision).toBe(3);
    fixture.workspace
      .prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      )
      .run(selectReqId);
    fixture.workspace
      .prepare(
        `UPDATE audit_events
         SET summary = 'Selected Skill default.', supply_publication_json = NULL
         WHERE request_id = ? AND action = 'catalog.skill-select'`
      )
      .run(selectReqId);
    await expect(
      runAs(fixture, ownerId, (ctx) => ops['catalog.skill-select'](selectInput, ctx))
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Reusing the expired import key for a remote source fails before revision checks or acquisition.
    const remoteInput = {
      workspaceId: fixture.workspaceId,
      requestId: importReqId,
      expectedRevision: 0,
      displayName: 'Expiry Skill',
      activate: true,
      source: 'https://invalid.example.test/unreachable-repo.git',
    };
    await expect(
      runAs(fixture, ownerId, (ctx) => ops['catalog.skill-import'](remoteInput, ctx))
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
  });

  it('serves all catalog reads and post-mutation result projections off Main without synchronous Main catalog loads (A4)', async () => {
    const { fixture, members, ops } = setup(1);
    const [ownerId] = members as [string];
    const mainLoadSpy = vi.spyOn(resourceCatalog, 'loadWorkspaceResourceCatalog');

    try {
      const ctx = makeContext(fixture.workspaceId, ownerId);
      const initial = await ops['catalog.read']({ workspaceId: fixture.workspaceId }, ctx);
      expect(initial.revision).toBe(0);

      const imported = await runAs(fixture, ownerId, (admittedCtx) =>
        ops['catalog.skill-import'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 0,
            displayName: 'Off Main Skill',
            activate: true,
            tree: skillTree('off-main-skill', 'v1 off main'),
          },
          admittedCtx
        )
      );
      const imported2 = await runAs(fixture, ownerId, (admittedCtx) =>
        ops['catalog.skill-import'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 1,
            displayName: 'Off Main Skill',
            activate: false,
            tree: skillTree('off-main-skill', 'v2 off main'),
          },
          admittedCtx
        )
      );

      expect(
        (await ops['catalog.skill-list']({ workspaceId: fixture.workspaceId }, ctx)).items
      ).toHaveLength(1);
      expect(
        (
          await ops['catalog.skill-version-list'](
            { workspaceId: fixture.workspaceId, skillId: imported.entry.id },
            ctx
          )
        ).items
      ).toHaveLength(2);
      expect(
        (
          await ops['catalog.skill-version-read'](
            {
              workspaceId: fixture.workspaceId,
              skillId: imported.entry.id,
              digest: imported.version.digest,
            },
            ctx
          )
        ).version.digest
      ).toBe(imported.version.digest);
      expect(
        (
          await ops['catalog.skill-content-read'](
            {
              workspaceId: fixture.workspaceId,
              skillId: imported.entry.id,
              digest: imported.version.digest,
              path: 'SKILL.md',
            },
            ctx
          )
        ).path
      ).toBe('SKILL.md');
      expect(
        (
          await ops['catalog.skill-diff'](
            {
              workspaceId: fixture.workspaceId,
              skillId: imported.entry.id,
              baseDigest: imported.version.digest,
              candidateDigest: imported2.version.digest,
            },
            ctx
          )
        ).changes
      ).toHaveLength(1);
      expect(
        (await ops['catalog.mcp-list']({ workspaceId: fixture.workspaceId }, ctx)).items
      ).toEqual([]);
      expect(
        (await ops['catalog.plugin-list']({ workspaceId: fixture.workspaceId }, ctx)).items
      ).toEqual([]);

      expect(mainLoadSpy).not.toHaveBeenCalled();
    } finally {
      mainLoadSpy.mockRestore();
    }
  });

  it('classifies used candidate decision and withdrawal keys with changed missing candidateId as idempotency_key_conflict before target lookup (round 3 A1)', async () => {
    const { fixture, members, ops } = setup(2);
    const [ownerId, memberId] = members as [string, string];

    const v1 = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Decision Key Skill',
          activate: true,
          tree: skillTree('decision-key-skill', 'base'),
        },
        ctx
      )
    );
    const cand1 = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-submit'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          skillId: v1.entry.id,
          baseDigest: v1.version.digest,
          summary: 'First candidate',
          tree: skillTree('decision-key-skill', 'v2'),
        },
        ctx
      )
    );
    const decideReqId = randomUUID();
    const decideInput = {
      workspaceId: fixture.workspaceId,
      requestId: decideReqId,
      expectedRevision: 2,
      candidateId: cand1.candidate.id,
      decision: 'promoted' as const,
      expectedCurrentDigest: v1.version.digest,
    };
    const decided = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.skill-candidate-decide'](decideInput, ctx)
    );
    expect(decided.revision).toBe(3);

    const missingCandidateId = allocateEntityId('cand');
    // Live receipt: reusing decideReqId with a different missing candidateId refuses 409 idempotency_key_conflict (never 404).
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-candidate-decide'](
          { ...decideInput, candidateId: missingCandidateId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Expired receipt: same changed missing candidateId still refuses 409 idempotency_key_conflict, and exact input replays.
    fixture.workspace
      .prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      )
      .run(decideReqId);
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-candidate-decide'](
          { ...decideInput, candidateId: missingCandidateId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
    expect(
      (
        await runAs(fixture, ownerId, (ctx) =>
          ops['catalog.skill-candidate-decide'](decideInput, ctx)
        )
      ).revision
    ).toBe(3);

    // Fresh requestId targeting a missing candidate keeps ordinary 404 skill_candidate_decision_failed.
    await expect(
      runAs(fixture, ownerId, (ctx) =>
        ops['catalog.skill-candidate-decide'](
          { ...decideInput, requestId: randomUUID(), candidateId: missingCandidateId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'skill_candidate_decision_failed', status: 404 });

    // Same ordering for candidate withdrawal (live conflict, expired conflict, exact replay, and fresh 404).
    const cand2 = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-submit'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 3,
          skillId: v1.entry.id,
          baseDigest: cand1.candidate.candidateDigest,
          summary: 'Second candidate',
          tree: skillTree('decision-key-skill', 'v3'),
        },
        ctx
      )
    );
    const withdrawReqId = randomUUID();
    const withdrawInput = {
      workspaceId: fixture.workspaceId,
      requestId: withdrawReqId,
      expectedRevision: 4,
      candidateId: cand2.candidate.id,
    };
    const withdrawn = await runAs(fixture, memberId, (ctx) =>
      ops['catalog.skill-candidate-withdraw'](withdrawInput, ctx)
    );
    expect(withdrawn.revision).toBe(5);

    await expect(
      runAs(fixture, memberId, (ctx) =>
        ops['catalog.skill-candidate-withdraw'](
          { ...withdrawInput, candidateId: missingCandidateId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    fixture.workspace
      .prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      )
      .run(withdrawReqId);
    await expect(
      runAs(fixture, memberId, (ctx) =>
        ops['catalog.skill-candidate-withdraw'](
          { ...withdrawInput, candidateId: missingCandidateId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });
    expect(
      (
        await runAs(fixture, memberId, (ctx) =>
          ops['catalog.skill-candidate-withdraw'](withdrawInput, ctx)
        )
      ).revision
    ).toBe(5);

    await expect(
      runAs(fixture, memberId, (ctx) =>
        ops['catalog.skill-candidate-withdraw'](
          { ...withdrawInput, requestId: randomUUID(), candidateId: missingCandidateId },
          ctx
        )
      )
    ).rejects.toMatchObject({ code: 'skill_candidate_withdraw_failed', status: 404 });
  });

  it('refuses interrupted Server MCP and Workspace connector publications separately from completed receipts and enforces closed worker validation (664daefc8 A2, B1)', async () => {
    const { fixture, members } = setup(1);
    const [ownerId] = members as [string];
    const adminCaller = {
      kind: 'user' as const,
      userId: ownerId,
      isDeploymentAdministrator: true,
    };
    const sender = {
      actor: { kind: 'user' as const, id: ownerId },
    };
    const client = getCoreStorageClient(fixture.dataRoot);

    // 1. A2 interrupted Server MCP publication: Commit 1 admission without Commit 2 refuses recovery_required
    //    and leaves the Server catalog untouched at revision 0.
    const interruptedServerReqId = randomUUID();
    const serverCreateInput = {
      requestId: interruptedServerReqId,
      expectedRevision: 0,
      displayName: 'Interrupted Tool',
      allowedTools: [] as string[],
      declaration: { kind: 'http' as const, endpoint: 'https://interrupted.example.test/mcp' },
    };
    await client.write(
      coreTarget(fixture.dataRoot),
      supplyStorageOperations.ops.serverCommandAdmit,
      {
        caller: adminCaller,
        sender,
        dataRoot: fixture.dataRoot,
        admissionAuditEventId: allocateEntityId('aud'),
        commandName: 'administration.server-mcp-create',
        input: serverCreateInput,
      }
    );
    await expect(
      createServerMcpOffMain(fixture.dataRoot, {
        caller: adminCaller,
        sender,
        command: serverCreateInput,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect((await readServerCatalogOffMain(fixture.dataRoot, adminCaller)).revision).toBe(0);

    // 2. A2 interrupted Workspace connector publication: Commit 1 without Commit 2 refuses recovery_required
    //    and leaves the Workspace catalog untouched at revision 0.
    const interruptedConnectorReqId = randomUUID();
    const interruptedDeclaration = {
      kind: 'http-openapi' as const,
      authentication: { kind: 'none' as const },
      connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
      actions: [
        {
          id: 'records',
          purpose: 'Read records',
          effect: 'read' as const,
          objectType: 'Record',
          targets: ['orgSlug'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'GET' as const,
            path: '/orgs/{org}/records',
            parameters: [
              {
                name: 'org',
                in: 'path' as const,
                required: true,
                schema: { connectionField: 'orgSlug' },
              },
            ],
            response: {
              successStatus: [200],
              schema: {
                type: 'object' as const,
                properties: {
                  ok: { type: 'boolean' as const },
                },
                required: ['ok'],
              },
            },
          },
        },
      ],
    };
    const connectorStageInput = {
      requestId: interruptedConnectorReqId,
      catalogScope: { kind: 'workspace' as const, workspaceId: fixture.workspaceId },
      entryId: 'interrupted-conn',
      expectedRevision: 0,
      declaration: interruptedDeclaration,
    };
    const wsTarget = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
      access: 'write',
    });
    await client.write(wsTarget, supplyStorageOperations.ops.commandAdmit, {
      caller: adminCaller,
      sender,
      dataRoot: fixture.dataRoot,
      admissionAuditEventId: allocateEntityId('aud'),
      commandName: 'administration.connector-stage',
      input: connectorStageInput,
    });
    await expect(
      stageConnectorOffMain(fixture.dataRoot, {
        caller: adminCaller,
        sender,
        command: connectorStageInput,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(
      (await readWorkspaceCatalogOffMain(fixture.dataRoot, fixture.workspaceId, adminCaller))
        .revision
    ).toBe(0);

    // 3. B1 closed worker boundary: create one Server MCP entry, then verify malformed/unexpected
    //    worker inputs fail closed with invalid_request (400) and never remove or mutate the entry.
    const created = await createServerMcpOffMain(fixture.dataRoot, {
      caller: adminCaller,
      sender,
      command: {
        requestId: randomUUID(),
        expectedRevision: 0,
        displayName: 'Protected Tool',
        allowedTools: [],
        declaration: { kind: 'http', endpoint: 'https://protected.example.test/mcp' },
      },
    });
    expect(created.value.entry.id).toBe('protected-tool');
    expect(created.value.revision).toBe(1);

    await expect(
      client.write(coreTarget(fixture.dataRoot), supplyStorageOperations.ops.serverMcpRemove, {
        caller: adminCaller,
        sender,
        dataRoot: fixture.dataRoot,
        admissionAuditEventId: null,
        input: { unexpectedField: true, mcpId: 'protected-tool' },
      } as never)
    ).rejects.toMatchObject({ code: 'invalid_request', status: 400 });

    const serverAfter = await readServerCatalogOffMain(fixture.dataRoot, adminCaller);
    expect(serverAfter.revision).toBe(1);
    expect(serverAfter.mcp.entries.find((item) => item.id === 'protected-tool')?.availability).toBe(
      'available'
    );
  });

  it('scopes Server command request keys by initiating actor across live and expired receipts and refuses Workspace revision replay when catalog.json is missing (A-PRT-102, A-PRT-105..106)', async () => {
    const { fixture, members, ops } = setup(2);
    const [adminA, adminB] = members as [string, string];
    const callerA = { kind: 'user' as const, userId: adminA, isDeploymentAdministrator: true };
    const callerB = { kind: 'user' as const, userId: adminB, isDeploymentAdministrator: true };
    const senderA = { actor: { kind: 'user' as const, id: adminA } };
    const senderB = { actor: { kind: 'user' as const, id: adminB } };
    const sharedReqId = randomUUID();

    // Two distinct administrators may use the same Server request UUID independently.
    const cmdA = {
      requestId: sharedReqId,
      expectedRevision: 0,
      displayName: 'Admin A Tool',
      allowedTools: [] as string[],
      declaration: { kind: 'http' as const, endpoint: 'https://admin-a.example.test/mcp' },
    };
    const first = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerA,
      sender: senderA,
      command: cmdA,
    });
    expect(first.replayed).toBe(false);
    expect(first.value.revision).toBe(1);

    const cmdB = {
      requestId: sharedReqId,
      expectedRevision: 1,
      displayName: 'Admin B Tool',
      allowedTools: [] as string[],
      declaration: { kind: 'http' as const, endpoint: 'https://admin-b.example.test/mcp' },
    };
    const second = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerB,
      sender: senderB,
      command: cmdB,
    });
    expect(second.replayed).toBe(false);
    expect(second.value.revision).toBe(2);

    // Each actor replays its own result and conflicts on changed input under its own key.
    const replayA = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerA,
      sender: senderA,
      command: cmdA,
    });
    expect(replayA).toMatchObject({ replayed: true, value: { revision: 1 } });
    const replayB = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerB,
      sender: senderB,
      command: cmdB,
    });
    expect(replayB).toMatchObject({ replayed: true, value: { revision: 2 } });
    await expect(
      createServerMcpOffMain(fixture.dataRoot, {
        caller: callerA,
        sender: senderA,
        command: { ...cmdA, displayName: 'Changed Admin A Tool' },
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Expire both Server receipts and confirm actor-scoped Audit fallback still separates both actors.
    fixture.core
      .prepare(
        `UPDATE idempotency_requests
         SET created_at = '2019-12-25T00:00:00.000Z', expires_at = '2020-01-01T00:00:00.000Z'
         WHERE request_id = ?`
      )
      .run(sharedReqId);
    const expiredReplayA = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerA,
      sender: senderA,
      command: cmdA,
    });
    expect(expiredReplayA).toMatchObject({ replayed: true, value: { revision: 1 } });
    const expiredReplayB = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerB,
      sender: senderB,
      command: cmdB,
    });
    expect(expiredReplayB).toMatchObject({ replayed: true, value: { revision: 2 } });
    await expect(
      createServerMcpOffMain(fixture.dataRoot, {
        caller: callerA,
        sender: senderA,
        command: { ...cmdA, displayName: 'Changed After Expiry' },
      })
    ).rejects.toMatchObject({ code: 'idempotency_key_conflict', status: 409 });

    // Workspace revision-only replay (skill-select) also verifies canonical catalog presence.
    const importRes = await runAs(fixture, adminA, (ctx) =>
      ops['catalog.skill-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Replay Check Skill',
          activate: true,
          tree: skillTree('replay-check-skill', 'v1 body'),
        },
        ctx
      )
    );
    const selectReqId = randomUUID();
    const selectInput = {
      workspaceId: fixture.workspaceId,
      requestId: selectReqId,
      skillId: importRes.entry.id,
      digest: importRes.version.digest,
      expectedCurrentDigest: importRes.version.digest,
      expectedRevision: 1,
    };
    const selected = await runAs(fixture, adminA, (ctx) =>
      ops['catalog.skill-select'](selectInput, ctx)
    );
    expect(selected.revision).toBe(2);

    const wsCatalogPath = resourceCatalog.resourceCatalogDocumentPath(fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: fixture.workspaceId,
    });
    const wsCatalogBackup = `${wsCatalogPath}.offline`;
    renameSync(wsCatalogPath, wsCatalogBackup);
    try {
      await expect(
        runAs(fixture, adminA, (ctx) => ops['catalog.skill-select'](selectInput, ctx))
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    } finally {
      renameSync(wsCatalogBackup, wsCatalogPath);
    }
    expect(
      await runAs(fixture, adminA, (ctx) => ops['catalog.skill-select'](selectInput, ctx))
    ).toEqual(selected);
  });

  it('checks target MCP binding revision and supplied fields on replay across both Server and Workspace scopes even when unrelated edits advance catalog.revision (A-PRT-105..106)', async () => {
    const { fixture, members, ops } = setup(2);
    const [adminA, adminB] = members as [string, string];
    const callerA = { kind: 'user' as const, userId: adminA, isDeploymentAdministrator: true };
    const callerB = { kind: 'user' as const, userId: adminB, isDeploymentAdministrator: true };
    const senderA = { actor: { kind: 'user' as const, id: adminA } };
    const senderB = { actor: { kind: 'user' as const, id: adminB } };

    // 1. Server scope: create entry (catalog rev 1, binding rev 1), update binding to rev 2 (timeout 5137).
    const createdServer = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerA,
      sender: senderA,
      command: {
        requestId: randomUUID(),
        expectedRevision: 0,
        id: 'srv-bind-check',
        displayName: 'Server Binding Check',
        allowedTools: ['search'],
        declaration: { kind: 'http', endpoint: 'https://srv-bind.example.test/mcp' },
      },
    });
    expect(createdServer.value.revision).toBe(1);
    const serverCatalogPath = resourceCatalog.resourceCatalogDocumentPath(fixture.dataRoot, {
      kind: 'server',
    });
    const serverCatalogRev1 = readFileSync(serverCatalogPath, 'utf8');

    const srvUpdateCmd = {
      requestId: randomUUID(),
      mcpId: 'srv-bind-check',
      expectedRevision: 1,
      bindingRevision: 1,
      allowedTools: ['search'],
      enabled: false,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 5137,
    };
    const srvUpdated = await updateServerMcpBindingOffMain(fixture.dataRoot, {
      reviewPolicy: readSupplyPolicy,
      caller: callerA,
      sender: senderA,
      command: srvUpdateCmd,
    });
    expect(srvUpdated.value.revision).toBe(2);
    const serverCatalogRev2 = readFileSync(serverCatalogPath, 'utf8');

    // Roll back catalog.json to rev 1 -> immediate replay refuses recovery_required.
    writeFileSync(serverCatalogPath, serverCatalogRev1);
    await expect(
      updateServerMcpBindingOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: srvUpdateCmd,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Advance catalog.json back to rev 2 via an UNRELATED entry -> binding is still rev 1 (< 2),
    // so replaying srvUpdateCmd MUST STILL refuse recovery_required without rewriting the catalog.
    const unrelatedServer = await createServerMcpOffMain(fixture.dataRoot, {
      caller: callerB,
      sender: senderB,
      command: {
        requestId: randomUUID(),
        expectedRevision: 1,
        id: 'srv-unrelated',
        displayName: 'Unrelated Server Tool',
        allowedTools: ['ping'],
        declaration: { kind: 'http', endpoint: 'https://srv-other.example.test/mcp' },
      },
    });
    expect(unrelatedServer.value.revision).toBe(2);
    const bytesBeforeStaleReplay = readFileSync(serverCatalogPath, 'utf8');
    await expect(
      updateServerMcpBindingOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: srvUpdateCmd,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
    expect(readFileSync(serverCatalogPath, 'utf8')).toBe(bytesBeforeStaleReplay);

    // Same binding revision (2) with contradictory timeoutMs on disk also refuses recovery_required.
    const contradictedDoc = JSON.parse(serverCatalogRev2) as {
      mcp: { bindings: Array<{ entryId: string; timeoutMs: number }> };
    };
    contradictedDoc.mcp.bindings.find((b) => b.entryId === 'srv-bind-check')!.timeoutMs = 60_000;
    writeFileSync(serverCatalogPath, `${JSON.stringify(contradictedDoc, null, 2)}\n`);
    await expect(
      updateServerMcpBindingOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: srvUpdateCmd,
      })
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Restore genuine rev 2 -> replay succeeds; then a genuinely newer binding update (rev 3) and
    // retained removal (rev 4) both keep the earlier rev 2 command replayable without republishing.
    writeFileSync(serverCatalogPath, serverCatalogRev2);
    expect(
      await updateServerMcpBindingOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: srvUpdateCmd,
      })
    ).toMatchObject({ replayed: true, value: { revision: 2 } });

    const srvLaterUpdate = await updateServerMcpBindingOffMain(fixture.dataRoot, {
      reviewPolicy: readSupplyPolicy,
      caller: callerA,
      sender: senderA,
      command: {
        ...srvUpdateCmd,
        requestId: randomUUID(),
        expectedRevision: 2,
        bindingRevision: 2,
        timeoutMs: 9123,
      },
    });
    expect(srvLaterUpdate.value.revision).toBe(3);
    expect(
      await updateServerMcpBindingOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: srvUpdateCmd,
      })
    ).toMatchObject({ replayed: true, value: { revision: 2 } });

    const srvRemoved = await removeServerMcpOffMain(fixture.dataRoot, {
      caller: callerA,
      sender: senderA,
      command: {
        requestId: randomUUID(),
        mcpId: 'srv-bind-check',
        expectedRevision: 3,
      },
    });
    expect(srvRemoved.value.revision).toBe(4);
    expect(
      await updateServerMcpBindingOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: srvUpdateCmd,
      })
    ).toMatchObject({ replayed: true, value: { revision: 2 } });

    // 2. Workspace scope: same binding-revision check on catalog.mcp-binding.
    const createdWs = await runAs(fixture, adminA, (ctx) =>
      ops['catalog.mcp-create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          id: 'ws-bind-check',
          displayName: 'Workspace Binding Check',
          allowedTools: ['search'],
          declaration: { kind: 'http', endpoint: 'https://ws-bind.example.test/mcp' },
        },
        ctx
      )
    );
    expect(createdWs.revision).toBe(1);
    const wsCatalogPath = resourceCatalog.resourceCatalogDocumentPath(fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: fixture.workspaceId,
    });
    const wsCatalogRev1 = readFileSync(wsCatalogPath, 'utf8');

    const wsUpdateInput = {
      workspaceId: fixture.workspaceId,
      requestId: randomUUID(),
      mcpId: 'ws-bind-check',
      expectedRevision: 1,
      bindingRevision: 1,
      allowedTools: ['search'],
      enabled: false,
      schemaPolicy: 'tracking' as const,
      timeoutMs: 5137,
    };
    const wsUpdated = await runAs(fixture, adminA, (ctx) =>
      ops['catalog.mcp-binding'](wsUpdateInput, ctx)
    );
    expect(wsUpdated.revision).toBe(2);
    const wsCatalogRev2 = readFileSync(wsCatalogPath, 'utf8');

    // Restore rev 1 and advance catalog to rev 2 via an unrelated Workspace MCP creation.
    writeFileSync(wsCatalogPath, wsCatalogRev1);
    const unrelatedWs = await runAs(fixture, adminB, (ctx) =>
      ops['catalog.mcp-create'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 1,
          id: 'ws-unrelated',
          displayName: 'Unrelated Workspace Tool',
          allowedTools: ['ping'],
          declaration: { kind: 'http', endpoint: 'https://ws-other.example.test/mcp' },
        },
        ctx
      )
    );
    expect(unrelatedWs.revision).toBe(2);
    await expect(
      runAs(fixture, adminA, (ctx) => ops['catalog.mcp-binding'](wsUpdateInput, ctx))
    ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

    // Restore rev 2 -> later update (rev 3) and removal (rev 4) both allow replay of wsUpdateInput.
    writeFileSync(wsCatalogPath, wsCatalogRev2);
    const wsLaterUpdate = await runAs(fixture, adminA, (ctx) =>
      ops['catalog.mcp-binding'](
        {
          ...wsUpdateInput,
          requestId: randomUUID(),
          expectedRevision: 2,
          bindingRevision: 2,
          timeoutMs: 9123,
        },
        ctx
      )
    );
    expect(wsLaterUpdate.revision).toBe(3);
    expect(
      (await runAs(fixture, adminA, (ctx) => ops['catalog.mcp-binding'](wsUpdateInput, ctx)))
        .revision
    ).toBe(2);

    const wsRemoved = await runAs(fixture, adminA, (ctx) =>
      ops['catalog.mcp-remove'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          mcpId: 'ws-bind-check',
          expectedRevision: 3,
        },
        ctx
      )
    );
    expect(wsRemoved.revision).toBe(4);
    expect(
      (await runAs(fixture, adminA, (ctx) => ops['catalog.mcp-binding'](wsUpdateInput, ctx)))
        .revision
    ).toBe(2);
  });

  it('refuses stale connector-select and connector-disable replays across unrelated catalog edits while preserving genuine later changes in both scopes (review2-n3-e4c65931a A1)', async () => {
    const { fixture, members } = setup(2);
    const [adminA, adminB] = members as [string, string];
    const callerA = { kind: 'user' as const, userId: adminA, isDeploymentAdministrator: true };
    const callerB = { kind: 'user' as const, userId: adminB, isDeploymentAdministrator: true };
    const senderA = { actor: { kind: 'user' as const, id: adminA } };
    const senderB = { actor: { kind: 'user' as const, id: adminB } };
    const makeDeclaration = (purpose: string) => ({
      kind: 'http-openapi' as const,
      authentication: { kind: 'none' as const },
      connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
      actions: [
        {
          id: 'records',
          purpose,
          effect: 'read' as const,
          objectType: 'Record',
          targets: ['orgSlug'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'GET' as const,
            path: '/orgs/{org}/records',
            parameters: [
              {
                name: 'org',
                in: 'path' as const,
                required: true,
                schema: { connectionField: 'orgSlug' },
              },
            ],
            response: {
              successStatus: [200],
              schema: {
                type: 'object' as const,
                properties: {
                  ok: { type: 'boolean' as const },
                },
                required: ['ok'],
              },
            },
          },
        },
      ],
    });
    const endpointFor = (region: 'US' | 'EU' | 'SEA') =>
      `https://${region.toLowerCase()}-records.example.invalid/api`;
    const makeConnection = (region: 'US' | 'EU' | 'SEA') => ({
      kind: 'http-openapi' as const,
      connectionId: 'conn-primary',
      endpoint: endpointFor(region),
      accountId: 'acct-primary',
      connectionValues: { orgSlug: 'org-primary' },
      workspaceIds: [fixture.workspaceId],
      audiences: { people: true, workers: false },
      grants: {},
    });

    const scopes: ReadonlyArray<{
      readonly label: string;
      readonly catalogScope:
        | { readonly kind: 'workspace'; readonly workspaceId: string }
        | { readonly kind: 'server' };
    }> = [
      {
        label: 'workspace',
        catalogScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
      },
      {
        label: 'server',
        catalogScope: { kind: 'server' },
      },
    ];

    for (const { label, catalogScope } of scopes) {
      const catalogPath = resourceCatalog.resourceCatalogDocumentPath(
        fixture.dataRoot,
        catalogScope
      );
      const entryId = `${label}-conn-main`;
      const serverStageReview = (
        id: string,
        region: 'US' | 'EU' | 'SEA',
        declaration: ReturnType<typeof makeDeclaration>
      ) =>
        catalogScope.kind === 'server'
          ? {
              proposedEndpoint: endpointFor(region),
              expectedProposalDigest: computeConnectorProposalDigest({
                entryId: id,
                endpoint: endpointFor(region),
                declaration,
              }),
            }
          : {};
      const serverSelectReview = (
        id: string,
        region: 'US' | 'EU' | 'SEA',
        declaration: ReturnType<typeof makeDeclaration>
      ) =>
        catalogScope.kind === 'server'
          ? {
              expectedProposalDigest: computeConnectorProposalDigest({
                entryId: id,
                endpoint: endpointFor(region),
                declaration,
              }),
            }
          : {};

      // Rev 1: stage connector v1.
      const declV1 = makeDeclaration(`${label} v1`);
      const stagedV1 = await stageConnectorOffMain(fixture.dataRoot, {
        caller: callerA,
        sender: senderA,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId,
          expectedRevision: 0,
          declaration: declV1,
          ...serverStageReview(entryId, 'US', declV1),
        },
      });
      expect(stagedV1.value.revision).toBe(1);

      // Rev 2: select connector with region US (binding revision 1).
      const selectUsCmd = {
        requestId: randomUUID(),
        catalogScope,
        entryId,
        expectedRevision: 1,
        versionDigest: stagedV1.value.versionDigest,
        connection: makeConnection('US'),
        ...serverSelectReview(entryId, 'US', declV1),
      };
      const selectedUs = await selectConnectorOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: selectUsCmd,
        authorized: true,
      });
      expect(selectedUs.value.revision).toBe(2);
      const catalogRev2 = readFileSync(catalogPath, 'utf8');

      // Rev 3: keep the same version digest and change region to EU (binding revision 2).
      const selectEuCmd = {
        requestId: randomUUID(),
        catalogScope,
        entryId,
        expectedRevision: 2,
        versionDigest: stagedV1.value.versionDigest,
        connection: makeConnection('EU'),
        ...serverSelectReview(entryId, 'EU', declV1),
      };
      const selectedEu = await selectConnectorOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: selectEuCmd,
        authorized: true,
      });
      expect(selectedEu.value.revision).toBe(3);
      const catalogRev3 = readFileSync(catalogPath, 'utf8');

      // Replay against live rev 3 succeeds cleanly.
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).toEqual({ value: { revision: 3 } });

      // Restore only the exact rev 2 catalog file -> replay refuses recovery_required.
      writeFileSync(catalogPath, catalogRev2);
      await expect(
        findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      // Another administrator stages an unrelated connector from base 2 (catalog back at rev 3)
      // and another from base 3 (catalog at rev 4 > 3). Both MUST refuse replay without republishing.
      const declOther1 = makeDeclaration(`${label} other 1`);
      const other1Id = `${label}-conn-other-1`;
      const unrelated1 = await stageConnectorOffMain(fixture.dataRoot, {
        caller: callerB,
        sender: senderB,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId: other1Id,
          expectedRevision: 2,
          declaration: declOther1,
          ...serverStageReview(other1Id, 'US', declOther1),
        },
      });
      expect(unrelated1.value.revision).toBe(3);
      const bytesAtStaleRev3 = readFileSync(catalogPath, 'utf8');
      await expect(
        findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      await expect(
        selectConnectorOffMain(fixture.dataRoot, {
          reviewPolicy: readSupplyPolicy,
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
          authorized: true,
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      expect(readFileSync(catalogPath, 'utf8')).toBe(bytesAtStaleRev3);

      const declOther2 = makeDeclaration(`${label} other 2`);
      const other2Id = `${label}-conn-other-2`;
      const unrelated2 = await stageConnectorOffMain(fixture.dataRoot, {
        caller: callerB,
        sender: senderB,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId: other2Id,
          expectedRevision: 3,
          declaration: declOther2,
          ...serverStageReview(other2Id, 'US', declOther2),
        },
      });
      expect(unrelated2.value.revision).toBe(4);
      const bytesAtStaleRev4 = readFileSync(catalogPath, 'utf8');
      await expect(
        findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });
      expect(readFileSync(catalogPath, 'utf8')).toBe(bytesAtStaleRev4);

      // Restore genuine rev 3 -> replay succeeds again.
      writeFileSync(catalogPath, catalogRev3);
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).toEqual({ value: { revision: 3 } });

      // Rev 4: stage v2 of the same connector, then Rev 5: source-only switch (same region EU, binding rev stays 2).
      const declV2 = makeDeclaration(`${label} v2`);
      const stagedV2 = await stageConnectorOffMain(fixture.dataRoot, {
        caller: callerA,
        sender: senderA,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId,
          expectedRevision: 3,
          declaration: declV2,
          ...serverStageReview(entryId, 'EU', declV2),
        },
      });
      expect(stagedV2.value.revision).toBe(4);
      const catalogRev4 = readFileSync(catalogPath, 'utf8');

      const selectV2Cmd = {
        requestId: randomUUID(),
        catalogScope,
        entryId,
        expectedRevision: 4,
        versionDigest: stagedV2.value.versionDigest,
        connection: makeConnection('EU'),
        ...serverSelectReview(entryId, 'EU', declV2),
      };
      const selectedV2 = await selectConnectorOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: selectV2Cmd,
        authorized: true,
      });
      expect(selectedV2.value.revision).toBe(5);
      const catalogRev5 = readFileSync(catalogPath, 'utf8');

      // Stale rev 4 + unrelated edit back to rev 5 must refuse replay of source-only v2 switch.
      writeFileSync(catalogPath, catalogRev4);
      const declOther3 = makeDeclaration(`${label} other 3`);
      const other3Id = `${label}-conn-other-3`;
      const unrelated3 = await stageConnectorOffMain(fixture.dataRoot, {
        caller: callerB,
        sender: senderB,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId: other3Id,
          expectedRevision: 4,
          declaration: declOther3,
          ...serverStageReview(other3Id, 'US', declOther3),
        },
      });
      expect(unrelated3.value.revision).toBe(5);
      await expect(
        findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectV2Cmd,
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      // Restore genuine rev 5 -> genuine later connection change (rev 6), disable (rev 7), and remove (rev 8)
      // all preserve replay of earlier selectEuCmd and selectV2Cmd.
      writeFileSync(catalogPath, catalogRev5);
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).toEqual({ value: { revision: 3 } });

      const selectSea = await selectConnectorOffMain(fixture.dataRoot, {
        reviewPolicy: readSupplyPolicy,
        caller: callerA,
        sender: senderA,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId,
          expectedRevision: 5,
          versionDigest: stagedV2.value.versionDigest,
          connection: makeConnection('SEA'),
          ...serverSelectReview(entryId, 'SEA', declV2),
        },
        authorized: true,
      });
      expect(selectSea.value.revision).toBe(6);
      const catalogRev6 = readFileSync(catalogPath, 'utf8');
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).toEqual({ value: { revision: 3 } });
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectV2Cmd,
        })
      ).toEqual({ value: { revision: 5 } });

      const disableCmd = {
        requestId: randomUUID(),
        catalogScope,
        entryId,
        expectedRevision: 6,
      };
      const disabled = await disableOrRemoveConnectorOffMain(fixture.dataRoot, {
        kind: 'disable',
        caller: callerA,
        sender: senderA,
        command: disableCmd,
      });
      expect(disabled.value.revision).toBe(7);
      const catalogRev7 = readFileSync(catalogPath, 'utf8');

      // Stale rev 6 (still enabled) + unrelated edit to rev 7 must refuse replay of disableCmd.
      writeFileSync(catalogPath, catalogRev6);
      const declOther4 = makeDeclaration(`${label} other 4`);
      const other4Id = `${label}-conn-other-4`;
      const unrelated4 = await stageConnectorOffMain(fixture.dataRoot, {
        caller: callerB,
        sender: senderB,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId: other4Id,
          expectedRevision: 6,
          declaration: declOther4,
          ...serverStageReview(other4Id, 'US', declOther4),
        },
      });
      expect(unrelated4.value.revision).toBe(7);
      await expect(
        disableOrRemoveConnectorOffMain(fixture.dataRoot, {
          kind: 'disable',
          caller: callerA,
          sender: senderA,
          command: disableCmd,
        })
      ).rejects.toMatchObject({ code: 'recovery_required', status: 409 });

      // Restore genuine rev 7 -> both earlier select and disable replay cleanly.
      writeFileSync(catalogPath, catalogRev7);
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).toEqual({ value: { revision: 3 } });
      expect(
        await disableOrRemoveConnectorOffMain(fixture.dataRoot, {
          kind: 'disable',
          caller: callerA,
          sender: senderA,
          command: disableCmd,
        })
      ).toMatchObject({ replayed: true, value: { revision: 7 } });

      // Genuine later removal (rev 8) also preserves replay of selectEuCmd and disableCmd.
      const removed = await disableOrRemoveConnectorOffMain(fixture.dataRoot, {
        kind: 'remove',
        caller: callerA,
        sender: senderA,
        command: {
          requestId: randomUUID(),
          catalogScope,
          entryId,
          expectedRevision: 7,
        },
      });
      expect(removed.value.revision).toBe(8);
      expect(
        await findConnectorSelectReplayOffMain(fixture.dataRoot, {
          caller: callerA,
          sender: senderA,
          command: selectEuCmd,
        })
      ).toEqual({ value: { revision: 3 } });
      expect(
        await disableOrRemoveConnectorOffMain(fixture.dataRoot, {
          kind: 'disable',
          caller: callerA,
          sender: senderA,
          command: disableCmd,
        })
      ).toMatchObject({ replayed: true, value: { revision: 7 } });
    }
  });

  it('refuses retired stdio across Server MCP and Workspace catalog public operations on live SQLite without disclosing commands while HTTP siblings work (A-SUP-22)', async () => {
    const seedPredecessorStdioInSqlite = (
      db: StorageFixture['core'],
      owner:
        | { readonly kind: 'server' }
        | { readonly kind: 'workspace'; readonly workspaceId: string },
      entryId: string,
      digest: string
    ) => {
      const tx: ConfigSqlHandle = {
        get: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          db.prepare(sql).get(...params) as T | undefined,
        all: <T = Record<string, unknown>>(sql: string, ...params: unknown[]) =>
          db.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => ({
          changes: db.prepare(sql).run(...params).changes,
        }),
      };
      const seeded = initializeConfigRevisionInTx(tx, supplyCatalogKindDescriptor, {
        key: supplyCatalogConfigKey(owner),
        origin: 'admitted-import',
        document: {
          schemaVersion: 2,
          scope: owner.kind,
          skills: { entries: [], versions: [], pins: [] },
          mcp: { entries: [], versions: [], bindings: [], disabledServerIds: [] },
          plugins: { entries: [], versions: [], installations: [] },
          connectors: { entries: [], versions: [] },
          lightApps: { entries: [], versions: [], pins: [] },
        },
        auditEventId: allocateEntityId('aud'),
        publishedAt: TIME,
        targetGeneration: 'gen_1',
        reason: 'Seed predecessor supply.catalog before simulating pre-9010 stdio row',
      });
      // Insert a simulated pre-9010 stdio row while keeping the exact current table schema intact.
      db.pragma('ignore_check_constraints = ON');
      try {
        db.prepare(
          `INSERT INTO supply_versions (family, entry_id, digest, format, created_at, mcp_transport_kind, schema_version)
           VALUES ('mcp', ?, ?, 'openkit-mcp-config-v1', ?, 'stdio', 1)`
        ).run(entryId, digest, TIME);
      } finally {
        db.pragma('ignore_check_constraints = OFF');
      }
      db.prepare(
        `INSERT INTO supply_revision_versions (revision_id, family, entry_id, digest, ordinal)
         VALUES (?, 'mcp', ?, ?, 0)`
      ).run(seeded.revisionId, entryId, digest);
      db.prepare(
        `INSERT INTO supply_entries (revision_id, family, entry_id, ordinal, availability, display_name, selected_digest)
         VALUES (?, 'mcp', ?, 0, 'available', 'Retired Stdio Entry', ?)`
      ).run(seeded.revisionId, entryId, digest);
    };

    const { fixture, members, ops } = setup(1);
    initializeFixturePolicy(fixture);
    const [ownerId] = members as [string];
    const retiredCommand = 'custom-local-stdio-runner';
    const retiredArg = 'old server.js';
    const serverOps = createServerMcpOperationImplementations({
      dataRoot: fixture.dataRoot,
      vaultUnlockState: { backend: () => null } as never,
      authorizeConnectorSelection: () => true,
      closeServerMcpSessions: async () => {},
    });
    const serverAdminCtx: AdmittedOperationContext = {
      ...makeContext(fixture.workspaceId, ownerId, true),
      scope: { kind: 'server' },
    };

    // 1. Write refusals on both catalog.mcp-create (Workspace) and administration.server-mcp-create (Server)
    //    must return exact owner-supported invalid_request (400), save nothing, and omit command/arguments.
    let wsWriteErr: unknown;
    try {
      await runAs(fixture, ownerId, (ctx) =>
        ops['catalog.mcp-create'](
          {
            workspaceId: fixture.workspaceId,
            requestId: randomUUID(),
            expectedRevision: 0,
            displayName: 'Retired Stdio',
            allowedTools: ['echo'],
            declaration: {
              kind: 'stdio',
              command: retiredCommand,
              args: [retiredArg, '--offline'],
            } as never,
          },
          ctx
        )
      );
    } catch (error) {
      wsWriteErr = error;
    }
    expect(wsWriteErr).toMatchObject({ code: 'invalid_request', status: 400 });
    const wsWriteText = wsWriteErr instanceof Error ? wsWriteErr.message : String(wsWriteErr);
    expect(wsWriteText).not.toContain(retiredCommand);
    expect(wsWriteText).not.toContain(retiredArg);
    expect(wsWriteText).not.toContain('--offline');
    const wsAfterRefusedWrite = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.read']({ workspaceId: fixture.workspaceId }, ctx)
    );
    expect(wsAfterRefusedWrite.revision).toBe(0);
    expect(wsAfterRefusedWrite.mcp).toEqual([]);

    let srvWriteErr: unknown;
    try {
      await serverOps['administration.server-mcp-create'](
        {
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Retired Server Stdio',
          allowedTools: ['echo'],
          declaration: {
            kind: 'stdio',
            command: retiredCommand,
            args: [retiredArg, '--offline'],
          } as never,
        },
        serverAdminCtx
      );
    } catch (error) {
      srvWriteErr = error;
    }
    expect(srvWriteErr).toMatchObject({ code: 'invalid_request', status: 400 });
    const srvWriteText = srvWriteErr instanceof Error ? srvWriteErr.message : String(srvWriteErr);
    expect(srvWriteText).not.toContain(retiredCommand);
    expect(srvWriteText).not.toContain(retiredArg);
    expect(srvWriteText).not.toContain('--offline');
    const srvAfterRefusedWrite = await serverOps['administration.server-mcp-list'](
      {},
      serverAdminCtx
    );
    expect(srvAfterRefusedWrite.revision).toBe(0);
    expect(srvAfterRefusedWrite.entries).toEqual([]);

    // 2. Plugin import with retired stdio + valid HTTP sibling keeps stdio unavailable with zero
    //    command/argument disclosure on diagnostics and catalog.read while the HTTP sibling works.
    const mixedPlugin = [
      ...pluginTree('mixed-stdio-http-plugin', 'Mixed plugin skill.'),
      {
        kind: 'file' as const,
        path: 'mcp.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
            mcpServers: {
              'retired-stdio': {
                type: 'stdio',
                command: retiredCommand,
                args: [retiredArg, '--offline'],
              },
              'healthy-http': { type: 'streamable-http', url: 'https://mcp.example.test/mcp' },
            },
          }),
          'utf8'
        ).toString('base64'),
      },
    ];
    const imported = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.plugin-import'](
        {
          workspaceId: fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          install: true,
          tree: mixedPlugin,
        },
        ctx
      )
    );
    expect(JSON.stringify(imported.diagnostics)).not.toContain(retiredCommand);
    expect(JSON.stringify(imported.diagnostics)).not.toContain(retiredArg);
    expect(JSON.stringify(imported.diagnostics)).not.toContain('--offline');

    const summary = await runAs(fixture, ownerId, (ctx) =>
      ops['catalog.read']({ workspaceId: fixture.workspaceId }, ctx)
    );
    expect(JSON.stringify(summary)).not.toContain(retiredCommand);
    expect(JSON.stringify(summary)).not.toContain(retiredArg);
    expect(JSON.stringify(summary)).not.toContain('--offline');
    expect(summary.mcp).toHaveLength(1);
    expect(summary.mcp[0]?.id).toBe('healthy-http');
    expect(summary.mcp[0]?.versions[0]?.transportKind).toBe('http');

    // 3. Predecessor Workspace SQLite revision holding mcp_transport_kind='stdio' fails closed on
    //    public catalog.read with zero command/arg disclosure while an unrelated HTTP Workspace works.
    const damagedWs = setup(1);
    initializeFixturePolicy(damagedWs.fixture);
    const [damagedWsOwnerId] = damagedWs.members as [string];
    seedPredecessorStdioInSqlite(
      damagedWs.fixture.workspace,
      { kind: 'workspace', workspaceId: damagedWs.fixture.workspaceId },
      'retired-echo',
      `sha256:${'e'.repeat(64)}`
    );
    damagedWs.fixture.workspace.close();
    damagedWs.fixture.core.close();
    await shutdownCoreStorageClient(damagedWs.fixture.dataRoot, { drain: true });

    let wsReadErr: unknown;
    try {
      await runAs(damagedWs.fixture, damagedWsOwnerId, (ctx) =>
        damagedWs.ops['catalog.read']({ workspaceId: damagedWs.fixture.workspaceId }, ctx)
      );
    } catch (error) {
      wsReadErr = error;
    }
    expect(wsReadErr).toBeDefined();
    expect(wsReadErr).toMatchObject({ status: 409, code: 'recovery_required' });
    const wsReadErrText = wsReadErr instanceof Error ? wsReadErr.message : String(wsReadErr);
    expect(wsReadErrText).not.toContain(retiredArg);
    expect(wsReadErrText).not.toContain('--offline');

    // 4. Predecessor Server SQLite revision holding mcp_transport_kind='stdio' fails closed on BOTH
    //    public administration.server-mcp-list and administration.server-mcp-read with zero disclosure,
    //    while an unrelated HTTP Workspace continues to work on catalog.read.
    const damagedSrv = setup(1);
    initializeFixturePolicy(damagedSrv.fixture);
    const [damagedSrvAdminId] = damagedSrv.members as [string];
    seedPredecessorStdioInSqlite(
      damagedSrv.fixture.core,
      { kind: 'server' },
      'legacy-stdio',
      `sha256:${'f'.repeat(64)}`
    );
    damagedSrv.fixture.workspace.close();
    damagedSrv.fixture.core.close();
    await shutdownCoreStorageClient(damagedSrv.fixture.dataRoot, { drain: true });

    const damagedSrvOps = createServerMcpOperationImplementations({
      dataRoot: damagedSrv.fixture.dataRoot,
      vaultUnlockState: { backend: () => null } as never,
      authorizeConnectorSelection: () => true,
      closeServerMcpSessions: async () => {},
    });
    const damagedSrvCtx: AdmittedOperationContext = {
      ...makeContext(damagedSrv.fixture.workspaceId, damagedSrvAdminId, true),
      scope: { kind: 'server' },
    };

    let srvListErr: unknown;
    try {
      await damagedSrvOps['administration.server-mcp-list']({}, damagedSrvCtx);
    } catch (error) {
      srvListErr = error;
    }
    expect(srvListErr).toBeDefined();
    expect(srvListErr).toMatchObject({ status: 409, code: 'recovery_required' });
    const srvListErrText = srvListErr instanceof Error ? srvListErr.message : String(srvListErr);
    expect(srvListErrText).not.toContain(retiredArg);
    expect(srvListErrText).not.toContain('--offline');

    let srvReadErr: unknown;
    try {
      await damagedSrvOps['administration.server-mcp-read'](
        { mcpId: 'legacy-stdio' },
        damagedSrvCtx
      );
    } catch (error) {
      srvReadErr = error;
    }
    expect(srvReadErr).toBeDefined();
    expect(srvReadErr).toMatchObject({ status: 409, code: 'recovery_required' });
    const srvReadErrText = srvReadErr instanceof Error ? srvReadErr.message : String(srvReadErr);
    expect(srvReadErrText).not.toContain(retiredArg);
    expect(srvReadErrText).not.toContain('--offline');

    // An unrelated Workspace on the same deployment with an HTTP MCP entry continues to work on catalog.read.
    await runAs(damagedSrv.fixture, damagedSrvAdminId, (ctx) =>
      damagedSrv.ops['catalog.mcp-create'](
        {
          workspaceId: damagedSrv.fixture.workspaceId,
          requestId: randomUUID(),
          expectedRevision: 0,
          displayName: 'Sibling HTTP',
          allowedTools: ['echo'],
          declaration: { kind: 'http', endpoint: 'https://sibling.example.test/mcp' },
        },
        ctx
      )
    );
    const healthyCatalog = await runAs(damagedSrv.fixture, damagedSrvAdminId, (ctx) =>
      damagedSrv.ops['catalog.read']({ workspaceId: damagedSrv.fixture.workspaceId }, ctx)
    );
    expect(healthyCatalog.mcp).toHaveLength(1);
    expect(healthyCatalog.mcp[0]?.transportKind).toBe('http');
  });

  it('refuses Workspace-scoped http-openapi connector staging without mutating Workspace revision while allowing reviewed Server-scoped staging', async () => {
    const { fixture, members, ops } = setup(1);
    initializeFixturePolicy(fixture);
    const [adminId] = members as [string];
    const serverOps = createServerMcpOperationImplementations({
      dataRoot: fixture.dataRoot,
      vaultUnlockState: { backend: () => null } as never,
      authorizeConnectorSelection: () => true,
      closeServerMcpSessions: async () => {},
    });
    const endpoint = 'https://records.example.invalid/api';
    const declaration = {
      kind: 'http-openapi' as const,
      authentication: { kind: 'none' as const },
      connectionFields: [{ name: 'orgSlug', required: true, maxLength: 64 }],
      actions: [
        {
          id: 'records',
          purpose: 'Read records',
          effect: 'read' as const,
          objectType: 'Record',
          targets: ['orgSlug'],
          dataClass: 'workspace' as const,
          openapi: {
            method: 'GET' as const,
            path: '/orgs/{org}/records',
            parameters: [
              {
                name: 'org',
                in: 'path' as const,
                required: true,
                schema: { connectionField: 'orgSlug' },
              },
            ],
            response: {
              successStatus: [200],
              schema: {
                type: 'object' as const,
                properties: { ok: { type: 'boolean' as const } },
                required: ['ok'],
              },
            },
          },
        },
      ],
    };
    const policy = await readSupplyPolicy(fixture.dataRoot);
    const wsStageDigest = computeConnectorProposalDigest({
      entryId: 'records-ws',
      endpoint,
      declaration,
    });

    // Workspace-scoped http-openapi staging MUST be refused both with Server review fields
    // (rejected by Workspace strict schema before write) and without them (rejected by
    // requireConnectorReview Server-only guard), leaving Workspace revision and records unchanged.
    await expect(
      runAs(fixture, adminId, (ctx) =>
        serverOps['administration.connector-stage'](
          {
            catalogScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
            entryId: 'records-ws',
            expectedRevision: 0,
            requestId: randomUUID(),
            declaration,
            proposedEndpoint: endpoint,
            expectedProposalDigest: wsStageDigest,
            expectedPolicyWrites: policy.writes,
          },
          { ...ctx, caller: { kind: 'user', userId: adminId, isDeploymentAdministrator: true } }
        )
      )
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      runAs(fixture, adminId, (ctx) =>
        serverOps['administration.connector-stage'](
          {
            catalogScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
            entryId: 'records-ws',
            expectedRevision: 0,
            requestId: randomUUID(),
            declaration,
          },
          { ...ctx, caller: { kind: 'user', userId: adminId, isDeploymentAdministrator: true } }
        )
      )
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });

    const wsAfterRefusal = await runAs(fixture, adminId, (ctx) =>
      ops['catalog.read']({ workspaceId: fixture.workspaceId }, ctx)
    );
    expect(wsAfterRefusal.revision).toBe(0);
    await expect(
      runAs(fixture, adminId, (ctx) =>
        serverOps['administration.connector-inspect'](
          {
            catalogScope: { kind: 'workspace', workspaceId: fixture.workspaceId },
            entryId: 'records-ws',
          },
          { ...ctx, caller: { kind: 'user', userId: adminId, isDeploymentAdministrator: true } }
        )
      )
    ).rejects.toMatchObject({ status: 404 });

    // Server-scoped http-openapi staging with exact reviewed digest succeeds cleanly.
    const srvStageDigest = computeConnectorProposalDigest({
      entryId: 'records-srv',
      endpoint,
      declaration,
    });
    const srvCtx: AdmittedOperationContext = {
      ...makeContext(fixture.workspaceId, adminId, true),
      scope: { kind: 'server' },
    };
    const stagedServer = await serverOps['administration.connector-stage'](
      {
        catalogScope: { kind: 'server' },
        entryId: 'records-srv',
        expectedRevision: 0,
        requestId: randomUUID(),
        declaration,
        proposedEndpoint: endpoint,
        expectedProposalDigest: srvStageDigest,
        expectedPolicyWrites: policy.writes,
      },
      srvCtx
    );
    expect(stagedServer.revision).toBe(1);
    const inspectedServer = await serverOps['administration.connector-inspect'](
      { catalogScope: { kind: 'server' }, entryId: 'records-srv' },
      srvCtx
    );
    expect(inspectedServer.entry.id).toBe('records-srv');
    expect(inspectedServer.revision).toBe(1);
  });
});
