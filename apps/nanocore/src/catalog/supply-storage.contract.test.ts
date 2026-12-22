import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CATALOG_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { allocateEntityId, writeRetainedV1 } from '@openkit/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { importArtifact } from '../artifacts.js';
import { listWorkspaceAuditEvents } from '../audit-events.js';
import type { Actor } from '../auth/identity.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { createSupplyModule } from '../composition/supply.js';
import type { AdmittedOperationContext } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { workspaceHistory } from '../runtime/work-history.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { createStorageFixture, type StorageFixture } from '../test-support/storage-fixture.js';
import { createCatalogOperationImplementations } from './catalog-operations.js';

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
    role: isDeploymentAdministrator ? 'admin' : 'owner',
    displayName: userId,
    subjectId: userId,
  };
  return {
    kind: 'public',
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

  it('composes all 23 CATALOG_OPERATION_DEFINITIONS operations in createSupplyModule', () => {
    const { fixture, runtimeConfig } = setup(1);
    const mod = createSupplyModule({
      dataRoot: fixture.dataRoot,
      runtimeConfig: runtimeConfig as never,
    });
    expect(mod.owner).toBe('Supply');
    for (const opId of Object.keys(CATALOG_OPERATION_DEFINITIONS)) {
      expect(typeof mod.operations?.[opId as keyof typeof CATALOG_OPERATION_DEFINITIONS]).toBe(
        'function'
      );
    }
  });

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

    const diff = ops['catalog.skill-diff'](
      {
        workspaceId: fixture.workspaceId,
        skillId: 'lint-helper',
        baseDigest: imported1.version.digest,
        candidateDigest: imported2.version.digest,
      },
      makeContext(fixture.workspaceId, ownerId)
    );
    expect(diff.changes.some((change) => change.path === 'SKILL.md')).toBe(true);

    // Pin v1 and verify pinAuditRef references a real stored audit event; replay preserves it.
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

    const summaryAfterPin = ops['catalog.read'](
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
        (event) => event.id === skillSummary?.pinAuditRef && event.action === 'catalog.skill-pin'
      )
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
    expect(() =>
      ops['catalog.skill-content-read'](
        {
          workspaceId: fixture.workspaceId,
          skillId: 'lint-helper',
          digest: imported1.version.digest,
          path: 'SKILL.md',
        },
        makeContext(fixture.workspaceId, ownerId)
      )
    ).toThrow(OperationError);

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

    const summary = ops['catalog.read'](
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
          event.action === 'catalog.skill-candidate-decide'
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

    const listedPlugins = ops['catalog.plugin-list'](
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
});
