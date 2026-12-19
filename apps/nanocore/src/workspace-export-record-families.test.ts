// Contract: docs/core/storage.md (workspace export content, lineage and usage accounting), docs/core/vault.md (use records, grants, injection plans and receipts in export) and docs/core/security.md (no backend locator in export).
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CapabilityUsageResponseSchema,
  WorkspaceExportResponseSchema,
} from '@openkit/app-api-schemas';
import { parseWorkspaceDataSourceCatalog } from '@openkit/config-schema';
import { describe, expect, it } from 'vitest';
import { recordWorkspaceAuditEvent } from './audit-events.js';
import {
  finishCapabilityCall,
  recordUsage,
  startCapabilityCall,
} from './capability/usage-ledger.js';
import { parseOkfDocument } from './knowledge/okf.js';
import { parseSourcePointer } from './knowledge/source-pointers.js';
import { recordProductPermissionDecision } from './policy/permission-decisions.js';
import { recordDataRootDeploymentMove } from './storage/db.js';
import { verifyWorkspaceExportTree } from './storage/workspace-export.js';
import {
  ensureLocalUser,
  FIXTURE_LOCAL_USER_ID as LOCAL_USER_ID,
} from './test-support/local-user.js';
import { operationRequest } from './test-support/operation-request.js';
import {
  artifactDigest,
  createApp,
  createDemoStore,
  createKnowledgeFixture,
  openTestWorkspaceDb,
  useServerRouteFixtures,
} from './test-support/server-route-fixture.js';
import { closeTestCoreDb, createTestCoreDb } from './test-support/store.js';
import { recordWorkspaceOwnerMembership } from './test-support/workspace-membership.js';
import { readTestWorkspaceNotebookSelection } from './test-support/workspace-notebook.js';
import { captureWorkspaceSourceFixture } from './test-support/workspace-source.js';
import { createVaultGrant } from './vault/vault-grants.js';
import { createVaultReference } from './vault/vault-references.js';
import { createVaultUseRecord } from './vault/vault-use-records.js';
import { createVaultInjectionPlan } from './vault-injection-plans.js';
import { createVaultInjectionReceipt } from './vault-injection-receipts.js';

useServerRouteFixtures();

/**
 * Returns the server-managed export root for one workspace export response.
 *
 * @param dataRoot Data root that owns server-managed exports.
 * @param workspaceId Workspace id used in the public export handle.
 * @param exportId Export id returned by the App API.
 * @returns Absolute export root path.
 */
function workspaceExportRoot(dataRoot: string, workspaceId: string, exportId: string): string {
  return join(dataRoot, 'server', 'exports', 'workspaces', workspaceId, exportId);
}

/**
 * Verifies one App API export tree and returns its root.
 *
 * @param dataRoot Data root that owns the export.
 * @param exportId Export id returned by workspace.export.
 * @returns Absolute verified export root.
 */
function verifiedExportRoot(dataRoot: string, exportId: string): string {
  const exportRoot = workspaceExportRoot(
    dataRoot,
    'ws_00000000-0000-7000-8000-000000000001',
    exportId
  );
  verifyWorkspaceExportTree({ exportRoot });
  return exportRoot;
}

/**
 * Reads one exported JSON record file.
 *
 * @param root Workspace export root.
 * @param path Export-relative record path.
 * @returns Parsed JSON record.
 */
function readExportJson(root: string, path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, path), 'utf8')) as Record<string, unknown>;
}

/**
 * Reads one exported line-oriented JSON record family.
 *
 * @param root Workspace export root.
 * @param path Export-relative record path.
 * @returns Parsed JSONL records.
 */
function readExportJsonl(root: string, path: string): Array<Record<string, unknown>> {
  const text = readFileSync(join(root, path), 'utf8').trim();
  return text ? text.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>) : [];
}

describe('workspace export record families', () => {
  it('uses the data-root deployment id for workspace export lineage', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-export-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    await recordDataRootDeploymentMove(dataRoot, 'dep_00000000-0000-7198-9759-a2c549718546');
    const store = await createDemoStore({ dataRoot });
    const app = await createApp({ coreDb, dataRoot, store });

    try {
      const exportRes = await app.request(
        ...operationRequest(
          'workspace.export',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          { method: 'POST' }
        )
      );

      expect(exportRes.status).toBe(200);
      const body = WorkspaceExportResponseSchema.parse(await exportRes.json());
      expect(body.manifest.sourceDeploymentId).toBe('dep_00000000-0000-7198-9759-a2c549718546');
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('records storage usage when a workspace export is written', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-export-storage-usage-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const app = await createApp({ coreDb, dataRoot, store });

    try {
      const exportRes = await app.request(
        ...operationRequest(
          'workspace.export',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          { method: 'POST' }
        )
      );
      const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());
      const usageRes = await app.request(
        ...operationRequest(
          'usage.read',
          { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
          {}
        )
      );

      expect(usageRes.status, await usageRes.clone().text()).toBe(200);
      const usage = CapabilityUsageResponseSchema.parse(await usageRes.json());
      expect(usage.capabilityCalls).toEqual([
        expect.objectContaining({
          capabilityId: 'storage.workspace_export',
          family: 'storage',
          operation: 'workspace.export.write',
          providerRef: 'nanocore-storage',
          serviceRef: 'workspace-export',
          status: 'succeeded',
          owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        }),
      ]);
      expect(usage.usageRecords).toHaveLength(2);
      expect(usage.usageRecords).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: 'storage',
            providerRef: 'nanocore-storage',
            quantity: exported.fileCount,
            source: 'workspace-export-inventory',
            unit: 'files',
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          }),
          expect.objectContaining({
            category: 'storage',
            providerRef: 'nanocore-storage',
            quantity: exported.totalBytes,
            source: 'workspace-export-inventory',
            unit: 'bytes',
            workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          }),
        ])
      );
    } finally {
      closeTestCoreDb(coreDb);
    }
  });

  it('exports capability usage ledger rows as line-oriented records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-import-usage-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const sourceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    let callId = '';
    try {
      const call = await startCapabilityCall({
        authorityActor: { kind: 'user', id: LOCAL_USER_ID },
        workspaceDb: sourceDb,
        callId: 'cap_00000000-0000-7314-89d4-4cbdd63256ba',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        requestId: '00000000-0000-4000-8000-00000000d731',
        family: 'llm',
        operation: 'quick_chat',
        capabilityId: 'inference.local.quick_chat',
        redactionClass: 'metadata',
        summary: 'Source capability call.',
        providerRef: 'provider:test',
        now: new Date('2026-07-06T00:00:00.000Z'),
      });
      callId = call.id;
      await recordUsage({
        workspaceDb: sourceDb,
        call,
        records: [
          {
            usageId: 'use_00000000-0000-7b13-9f7f-fef1eecae052',
            category: 'llm',
            unit: 'tokens',
            quantity: 42,
            modelId: 'model_test',
            providerRef: 'provider:test',
            source: 'unit-test',
          },
        ],
        now: new Date('2026-07-06T00:00:01.000Z'),
      });
      await finishCapabilityCall({
        workspaceDb: sourceDb,
        callId,
        status: 'succeeded',
        now: new Date('2026-07-06T00:00:02.000Z'),
      });
    } finally {
      closeTestCoreDb(sourceDb);
    }
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/capability-calls.jsonl');
    expect(exported.checkedFiles).toContain('records/usage-records.jsonl');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const calls = readFileSync(join(exportRoot, 'records/capability-calls.jsonl'), 'utf8');
    const usage = readFileSync(join(exportRoot, 'records/usage-records.jsonl'), 'utf8');
    expect(calls).toContain(callId);
    expect(calls).toContain('inference.local.quick_chat');
    expect(calls).toContain('succeeded');
    expect(calls).toContain('provider:test');
    expect(usage).toContain('use_00000000-0000-7b13-9f7f-fef1eecae052');
    expect(usage).toContain(callId);
    expect(usage).toContain('"quantity":42');
    closeTestCoreDb(coreDb);
  });

  it('exports representative workspace records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-round-trip-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    await store.createThread('ws_00000000-0000-7000-8000-000000000001', 'Round trip thread');
    ensureLocalUser(coreDb);
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: LOCAL_USER_ID,
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    const sourceContent = 'Round trip captured Source.';
    const sourceDigest = artifactDigest(sourceContent);
    const originalSource = await captureWorkspaceSourceFixture({
      dataRoot,
      store,
      coreDb,
      userId: LOCAL_USER_ID,
      source: {
        id: 'ks_00000000-0000-763c-8bd1-03db28758e4d',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        kind: 'document',
        title: 'Round trip source',
        uri: 'workspace://ws_00000000-0000-7000-8000-000000000001/docs/round-trip.md',
        contentDigest: sourceDigest,
        originatingThreadId: null,
        originatingTurnId: null,
        originatingFileId: null,
        capturedAt: '2026-07-06T00:00:02.000Z',
        createdAt: '2026-07-06T00:00:02.000Z',
        updatedAt: '2026-07-06T00:00:02.000Z',
      },
      content: sourceContent,
    });
    const sourceReference = await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file:round-trip-source',
      displayName: 'Round trip provider key',
      ownerScope: 'workspace',
      referenceId: 'vault_00000000-0000-7dc0-83c0-1a11904fc300',
      secretKind: 'provider-api-key',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-06T00:00:03.000Z',
    });
    const sourceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      recordWorkspaceAuditEvent({
        workspaceDb: sourceDb,
        auditEventId: 'aud_00000000-0000-741a-88fe-6383c4684791',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        requestId: '00000000-0000-4000-8000-00000000d746',
        category: 'system',
        action: 'workspace.round_trip_source',
        resource: 'workspace:ws_00000000-0000-7000-8000-000000000001',
        outcome: 'succeeded',
        severity: 'info',
        summary: 'Round-trip source event.',
        now: new Date('2026-07-06T00:00:04.000Z'),
      });
    } finally {
      closeTestCoreDb(sourceDb);
    }
    const app = await createApp({ coreDb, dataRoot, store });
    await createKnowledgeFixture(app, store, {
      title: 'Round trip knowledge',
      content: 'Keep this entry in the export.',
    });

    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());
    const sourceRoot = workspaceExportRoot(
      dataRoot,
      'ws_00000000-0000-7000-8000-000000000001',
      exported.exportId
    );
    verifyWorkspaceExportTree({ exportRoot: sourceRoot });
    expect(readExportJson(sourceRoot, 'records/workspace-record.json')).not.toHaveProperty(
      'counts'
    );
    expect(
      readExportJsonl(sourceRoot, 'records/threads.jsonl').map((thread) => thread.name)
    ).toContain('Round trip thread');
    expect(
      readExportJsonl(sourceRoot, 'records/knowledge.jsonl').map(
        (page) =>
          parseOkfDocument({ path: page.path, content: page.content }).document?.frontmatter.title
      )
    ).toContain('Round trip knowledge');
    expect(exported.checkedFiles).not.toContain('records/knowledge-sources.jsonl');
    const selection = readTestWorkspaceNotebookSelection(
      dataRoot,
      'ws_00000000-0000-7000-8000-000000000001'
    );
    const originalPointer = parseSourcePointer(
      { dataRoot, ownerScope: { kind: 'workspace', workspaceId: originalSource.workspaceId } },
      originalSource.id,
      selection.notebook.readSourcePointers(selection.head.notebookCommit)[originalSource.id]!,
      selection
    );
    const pointerPath = exported.checkedFiles.find((path) =>
      path.endsWith(`/sources/${originalSource.id}.md`)
    );
    expect(pointerPath).toBeDefined();
    expect(readFileSync(join(sourceRoot, pointerPath!), 'utf8')).toBe(originalPointer.content);
    const rawPath = exported.checkedFiles.find((path) =>
      path.endsWith(`/raw/${originalPointer.fields.contentRef.locator.path}`)
    );
    expect(rawPath).toBeDefined();
    expect(readFileSync(join(sourceRoot, rawPath!), 'utf8')).toBe(sourceContent);
    expect(readExportJsonl(sourceRoot, 'records/audit-events.jsonl')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'workspace.round_trip_source',
          requestId: '00000000-0000-4000-8000-00000000d746',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        }),
      ])
    );
    expect(readExportJsonl(sourceRoot, 'records/vault-references.jsonl')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          backendKind: sourceReference.backendKind,
          displayName: sourceReference.displayName,
          secretKind: sourceReference.secretKind,
          sourceReferenceId: sourceReference.referenceId,
        }),
      ])
    );
    expect(JSON.stringify(exported)).not.toContain(dataRoot);
    closeTestCoreDb(coreDb);
  });

  it('exports workspace vault use records as line-oriented records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-import-vault-use-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://redacted-source',
      displayName: 'Workspace GitHub token',
      ownerScope: 'workspace',
      referenceId: 'vault_00000000-0000-73d3-b1a3-1e62326fe390',
      secretKind: 'github-token',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-06T00:00:00.000Z',
    });
    const sourceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await createVaultUseRecord(sourceDb, {
        useId: 'vu_00000000-0000-71ee-950d-3889f5c6eae6',
        ownerScope: 'workspace',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        vaultReferenceId: 'vault_00000000-0000-73d3-b1a3-1e62326fe390',
        materialVersion: 3,
        backendKind: 'encrypted-file',
        resolvingPath: 'provider',
        capabilityCallId: 'cap_00000000-0000-7d74-a30d-b4ef318b293e',
        outcome: 'succeeded',
        auditEventId: 'aud_00000000-0000-754b-b414-a4452aa3ecc1',
        usedAt: '2026-07-06T00:10:00.000Z',
      });
    } finally {
      closeTestCoreDb(sourceDb);
    }
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/vault-use-records.jsonl');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const useText = readFileSync(join(exportRoot, 'records/vault-use-records.jsonl'), 'utf8');
    expect(useText).toContain('vu_00000000-0000-71ee-950d-3889f5c6eae6');
    expect(useText).toContain('vault_00000000-0000-73d3-b1a3-1e62326fe390');
    expect(useText).toContain('encrypted-file');
    expect(useText).toContain('"materialVersion":3');
    expect(useText).toContain('aud_00000000-0000-754b-b414-a4452aa3ecc1');
    expect(useText).not.toContain('redacted-source');
    closeTestCoreDb(coreDb);
  });

  it('exports workspace vault grants as line-oriented records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-import-vault-grant-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const sourceReference = await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://redacted-source',
      displayName: 'Workspace GitHub token',
      ownerScope: 'workspace',
      referenceId: 'vault_00000000-0000-73d3-b1a3-1e62326fe390',
      secretKind: 'github-token',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-06T00:00:00.000Z',
    });
    await createVaultGrant(coreDb, {
      grantId: 'grant_00000000-0000-7d2a-8f88-5d41a9feb840',
      vaultReferenceId: sourceReference.referenceId,
      ownerScope: 'workspace',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      subjectSummary: 'GitHub MCP read access',
      targetAgentId: 'assistant',
      targetCapabilityId: 'mcp.github.call_tool',
      allowedInjectionPaths: ['backend-provider'],
      lifetime: 'workspace',
      policyDecisionId: 'pd_00000000-0000-7c23-a787-0184e39daa30',
      expiresAt: '2026-07-07T00:00:00.000Z',
      now: () => '2026-07-06T00:11:00.000Z',
    });
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/vault-grants.jsonl');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const grantText = readFileSync(join(exportRoot, 'records/vault-grants.jsonl'), 'utf8');
    expect(grantText).toContain('grant_00000000-0000-7d2a-8f88-5d41a9feb840');
    expect(grantText).toContain('vault_00000000-0000-73d3-b1a3-1e62326fe390');
    expect(grantText).toContain('GitHub MCP read access');
    expect(grantText).toContain('backend-provider');
    expect(grantText).toContain('pd_00000000-0000-7c23-a787-0184e39daa30');
    expect(grantText).toContain('2026-07-07T00:00:00.000Z');
    expect(grantText).not.toContain('redacted-source');
    expect(grantText).not.toContain('imported-history');
    closeTestCoreDb(coreDb);
  });

  it('exports workspace injection plans as line-oriented records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-import-injection-plan-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const sourceReference = await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://redacted-source',
      displayName: 'Workspace Codex auth',
      ownerScope: 'workspace',
      referenceId: 'vault_00000000-0000-7f95-be74-a37d48fc6020',
      secretKind: 'codex-auth-json',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-06T00:00:00.000Z',
    });
    await createVaultGrant(coreDb, {
      grantId: 'grant_00000000-0000-7d8f-874f-223ba3091d31',
      vaultReferenceId: sourceReference.referenceId,
      ownerScope: 'workspace',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      subjectSummary: 'Codex auth runtime file',
      allowedInjectionPaths: ['runtime-file'],
      lifetime: 'launch',
      policyDecisionId: 'pd_00000000-0000-7544-9828-94bbb3851453',
      now: () => '2026-07-06T00:12:00.000Z',
    });
    await createVaultInjectionPlan(coreDb, {
      planId: 'plan_ws_demo_codex_auth',
      grantId: 'grant_00000000-0000-7d8f-874f-223ba3091d31',
      capabilityId: 'runtime.codex_auth',
      injectionVisibility: 'runtime-file',
      targetPath: '/sandbox/.codex/auth.json',
      expirationBehavior: 'expire-with-agent-session',
      revocationBehavior: 'mark-stale-session',
      redactionRule: 'path-only',
      backendCapabilityRequirement: 'runtime-file-upload',
      now: () => '2026-07-06T00:12:01.000Z',
    });
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/vault-injection-plans.jsonl');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const planText = readFileSync(join(exportRoot, 'records/vault-injection-plans.jsonl'), 'utf8');
    expect(planText).toContain('plan_ws_demo_codex_auth');
    expect(planText).toContain('grant_00000000-0000-7d8f-874f-223ba3091d31');
    expect(planText).toContain('runtime.codex_auth');
    expect(planText).toContain('/sandbox/.codex/auth.json');
    expect(planText).toContain('expire-with-agent-session');
    expect(planText).toContain('path-only');
    expect(planText).not.toContain('redacted-source');
    closeTestCoreDb(coreDb);
  });

  it('exports workspace injection receipts as line-oriented records', async () => {
    const dataRoot = mkdtempSync(
      join(tmpdir(), 'openkit-workspace-import-injection-receipt-route-')
    );
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const sourceReference = await createVaultReference(coreDb, {
      backendKind: 'encrypted-file',
      backendLocator: 'encrypted-file://redacted-source',
      displayName: 'Workspace GitHub token',
      ownerScope: 'workspace',
      referenceId: 'vault_00000000-0000-777f-a114-c2a027d51420',
      secretKind: 'github-token',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      now: () => '2026-07-06T00:00:00.000Z',
    });
    await createVaultGrant(coreDb, {
      grantId: 'grant_00000000-0000-76c8-a30c-dafaa6d843fb',
      vaultReferenceId: sourceReference.referenceId,
      ownerScope: 'workspace',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      subjectSummary: 'GitHub push token',
      targetCapabilityId: 'mcp.github.call_tool',
      allowedInjectionPaths: ['backend-provider'],
      lifetime: 'capability-call',
      policyDecisionId: 'pd_00000000-0000-7b9e-bcd3-81ca634d1ba7',
      now: () => '2026-07-06T00:13:00.000Z',
    });
    await createVaultInjectionPlan(coreDb, {
      planId: 'plan_ws_demo_github_receipt',
      grantId: 'grant_00000000-0000-76c8-a30c-dafaa6d843fb',
      capabilityId: 'mcp.github.call_tool',
      injectionVisibility: 'backend-provider',
      expirationBehavior: 'expire-after-capability-call',
      revocationBehavior: 'revoke-backend-handle',
      redactionRule: 'backend-summary-only',
      backendCapabilityRequirement: 'native-handle',
      now: () => '2026-07-06T00:13:01.000Z',
    });
    await createVaultInjectionReceipt(coreDb, {
      receiptId: 'receipt_ws_demo_github',
      planId: 'plan_ws_demo_github_receipt',
      grantId: 'grant_00000000-0000-76c8-a30c-dafaa6d843fb',
      capabilityCallId: 'cap_00000000-0000-7688-9d5d-2e36e0d9825a',
      backendSummary: 'encrypted-file material v7 injected as backend handle',
      injectedAt: '2026-07-06T00:13:02.000Z',
      expiresAt: '2026-07-06T00:18:02.000Z',
      revocationStatus: 'active',
      auditEventId: 'aud_00000000-0000-76e0-9243-800f96a0f153',
    });
    const sourceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await createVaultUseRecord(sourceDb, {
        useId: 'vu_00000000-0000-7f50-b749-23194ce8d0c8',
        ownerScope: 'workspace',
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        vaultReferenceId: sourceReference.referenceId,
        materialVersion: 7,
        backendKind: 'encrypted-file',
        resolvingPath: 'plan',
        planId: 'plan_ws_demo_github_receipt',
        receiptId: 'receipt_ws_demo_github',
        capabilityCallId: 'cap_00000000-0000-7688-9d5d-2e36e0d9825a',
        outcome: 'succeeded',
        auditEventId: 'aud_00000000-0000-746c-8e40-3ecbbe3f0ea9',
        usedAt: '2026-07-06T00:13:03.000Z',
      });
    } finally {
      closeTestCoreDb(sourceDb);
    }
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/vault-injection-receipts.jsonl');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const receiptText = readFileSync(
      join(exportRoot, 'records/vault-injection-receipts.jsonl'),
      'utf8'
    );
    const useText = readFileSync(join(exportRoot, 'records/vault-use-records.jsonl'), 'utf8');
    expect(receiptText).toContain('receipt_ws_demo_github');
    expect(receiptText).toContain('plan_ws_demo_github_receipt');
    expect(receiptText).toContain('grant_00000000-0000-76c8-a30c-dafaa6d843fb');
    expect(receiptText).toContain('cap_00000000-0000-7688-9d5d-2e36e0d9825a');
    expect(receiptText).toContain('encrypted-file material v7 injected as backend handle');
    expect(receiptText).toContain('aud_00000000-0000-76e0-9243-800f96a0f153');
    expect(useText).toContain('vu_00000000-0000-7f50-b749-23194ce8d0c8');
    expect(useText).toContain('receipt_ws_demo_github');
    expect(receiptText).not.toContain('redacted-source');
    expect(useText).not.toContain('redacted-source');
    closeTestCoreDb(coreDb);
  });

  it('exports workspace data source catalogs', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-import-data-sources-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    const catalogRoot = join(
      dataRoot,
      'workspaces',
      'ws_00000000-0000-7000-8000-000000000001',
      'config'
    );
    mkdirSync(catalogRoot, { recursive: true });
    writeFileSync(
      join(catalogRoot, 'data-sources.jsonc'),
      `${JSON.stringify(
        parseWorkspaceDataSourceCatalog({
          schemaVersion: 1,
          sources: [
            {
              id: 'repo_default',
              kind: 'git',
              displayName: 'OpenKit repository',
              locator: { repositoryResourceId: 'repo_default' },
              access: 'read-write',
              sensitivity: 'internal',
              allowedSlotKinds: ['worktree'],
              status: 'active',
            },
          ],
        }),
        null,
        2
      )}\n`
    );
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/data-sources.json');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const catalog = readFileSync(join(exportRoot, 'records/data-sources.json'), 'utf8');
    expect(catalog).toContain('repo_default');
    expect(catalog).toContain('git');
    expect(catalog).toContain('worktree');
    expect(JSON.stringify(exported)).not.toContain(dataRoot);
    closeTestCoreDb(coreDb);
  });

  it('exports workspace permission decisions as line-oriented records', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-import-permission-route-'));
    const coreDb = createTestCoreDb(dataRoot);
    const store = await createDemoStore({ dataRoot });
    await store.createTurn(
      'ws_00000000-0000-7000-8000-000000000001',
      'th_00000000-0000-7000-8000-000000000001',
      'Record permission decision',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      {
        turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      }
    );
    await store.createItem({
      approvalRequestId: 'ap_source_repo_push',
      completedAt: '2026-07-06T00:01:00.000Z',
      createdAt: '2026-07-06T00:01:00.000Z',
      description: 'Portable historical approval.',
      id: 'it_00000000-0000-779a-af5a-fd424564ba23',
      kind: 'permission',
      status: 'completed',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      title: 'Approve source Git push',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      type: 'approval-request',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
    });
    await store.createItem({
      approvalRequestId: 'ap_source_repo_push',
      completedAt: '2026-07-06T00:01:01.000Z',
      createdAt: '2026-07-06T00:01:01.000Z',
      decision: 'granted',
      id: 'it_00000000-0000-77bf-a038-0c424a4660e7',
      decidedAt: '2026-07-06T00:01:01.000Z',
      status: 'completed',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      causationId: 'it_00000000-0000-779a-af5a-fd424564ba23',
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
      type: 'approval-decision',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
    });
    await store.updateTurn('tu_00000000-0000-77e3-bfde-66477d556f64', {
      completedAt: '2026-07-06T00:01:01.000Z',
      status: 'completed',
    });
    const sourceDb = openTestWorkspaceDb(coreDb, 'ws_00000000-0000-7000-8000-000000000001');
    try {
      await recordProductPermissionDecision({
        action: 'runtime.launch',
        contextSummary: {
          requestId: '00000000-0000-4000-8000-00000000d781',
          threadId: 'th_00000000-0000-7000-8000-000000000001',
          turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        },
        decisionId: 'pd_00000000-0000-79a4-ab33-cdc8e2bb484e',
        enforcementPoint: 'runtime.worker_turn_loop.start',
        ownerScope: 'workspace',
        policyEngineVersion: 'nanocore-worker-policy:v1',
        policySnapshotId: 'worker_turn_launch_policy',
        reasonCode: 'worker_turn_start_allowed',
        resourceSummary: { kind: 'worker-turn', turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64' },
        result: 'allow',
        subjectSummary: { id: 'worker-coordinator', kind: 'nanocore' },
        workspaceDb: sourceDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        now: new Date('2026-07-06T00:02:00.000Z'),
      });
      await recordProductPermissionDecision({
        action: 'repo.push',
        approvalId: 'ap_source_repo_push',
        contextSummary: { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        decisionId: 'pd_00000000-0000-76c9-96e8-a09110d16732',
        enforcementPoint: 'repo.push.approval_response',
        ownerScope: 'workspace',
        policyEngineVersion: 'nanocore-approval-policy:v1',
        policySnapshotId: 'policy_snapshot_runtime',
        reasonCode: 'repo_push_approved',
        resourceSummary: {
          kind: 'git-push-target',
          repositoryResourceId: 'repo_default',
          targetBranch: 'main',
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        },
        result: 'allow',
        subjectSummary: { kind: 'user', userId: 'usr_00000000-0000-7000-8000-000000000001' },
        workspaceDb: sourceDb,
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        now: new Date('2026-07-06T00:02:01.000Z'),
      });
    } finally {
      closeTestCoreDb(sourceDb);
    }
    const app = await createApp({ coreDb, dataRoot, store });
    const exportRes = await app.request(
      ...operationRequest(
        'workspace.export',
        { workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
        { method: 'POST' }
      )
    );
    const exported = WorkspaceExportResponseSchema.parse(await exportRes.json());

    expect(exported.checkedFiles).toContain('records/permission-decisions.jsonl');
    const exportRoot = verifiedExportRoot(dataRoot, exported.exportId);
    const decisionText = readFileSync(
      join(exportRoot, 'records/permission-decisions.jsonl'),
      'utf8'
    );
    expect(decisionText).toContain('pd_00000000-0000-79a4-ab33-cdc8e2bb484e');
    expect(decisionText).toContain('runtime.launch');
    expect(decisionText).toContain('worker_turn_start_allowed');
    expect(decisionText).toContain('pd_00000000-0000-76c9-96e8-a09110d16732');
    expect(decisionText).toContain('repo.push');
    expect(decisionText).toContain('repo_push_approved');
    expect(decisionText).toContain('ap_source_repo_push');
    expect(decisionText).not.toContain('apr_imported_');
    closeTestCoreDb(coreDb);
  });
});
