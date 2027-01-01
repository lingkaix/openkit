// openkit-test-platform: posix
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import {
  type ActivateWorkerEnvironmentRequest,
  type ActivateWorkerEnvironmentResponse,
  type WorkerEnvironmentAuthoredCandidateArtifact,
  type WorkerEnvironmentResolvedCandidateArtifact,
  workerEnvironmentActivationConfirmation,
} from '@openkit/app-api-schemas';
import {
  type ActorRef,
  type AuditEvent,
  allocateEntityId,
  deriveEntityId,
} from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  commitArtifactVersion,
  importArtifact,
  introduceArtifact,
  keepConfigurationOutcome,
  outputArtifact,
  withUploadedFile,
} from '../files/artifacts.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import {
  recordWorkspaceInputSnapshot,
  recordWorkspaceMaterializationRecord,
} from '../files/workspace-materialization-records.js';
import { recordWorkspaceSyncReview } from '../files/workspace-stage-review-records.js';
import {
  acceptArtifactVersion,
  artifactVersionRecordPath,
  contentDigestOf,
  readArtifactVersionRecord,
} from '../history/artifact-version-records.js';
import { openThread } from '../history/thread-commands.js';
import { workspaceHistory } from '../history/work-history.js';
import { createThread, createTurn, endTurn } from '../history/work-history-writes.js';
import { readAuditEventRowV1 } from '../policy/retained-records-v1.js';
import { workerToolOperations } from '../runtime/worker-tool-operations.js';
import { disposeCores, ok, seedTeam, startCore } from '../test-support/core-process.js';
import { contentDigest, importFile } from '../test-support/workspace-content.js';
import {
  acceptWorkerEnvironmentPrepareOffMain,
  completeWorkerEnvironmentPrepareOffMain,
  finishWorkerEnvironmentActivateOffMain,
  recoverWorkerEnvironmentPrepareOffMain,
  startWorkerEnvironmentActivateOffMain,
  workerEnvAuthoredArtifactId,
} from '../worker-environments/worker-environment-storage-ops.js';
import { contentMount } from './content-body.js';
import { getCoreStorageClient } from './core-write-entry.js';
import type { StorageWriteTx } from './core-write-operation-table.js';
import { openWorkspaceDb } from './db.js';
import { resolveDataRootPath } from './fs-layout.js';
import { CORE_CALLER, EMPTY_CLOSED_THREADS, type StorageCaller } from './storage-caller.js';
import { createStorageFixture, type StorageFixture } from './test-support/storage-fixture.js';
import { workspaceTarget } from './workspace-target.js';

const fixtures: StorageFixture[] = [];

afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.close();
  }
});

afterAll(disposeCores);

const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;
const CONFIG_REV = `sha256:${'c'.repeat(64)}`;
const TARGET_GENERATION = `sha256:${'f'.repeat(64)}`;

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

function upload<T>(
  fixture: StorageFixture,
  bytes: string,
  accept: (payloadPath: string) => Promise<T>
): Promise<T> {
  return withUploadedFile(
    {
      dataRoot: fixture.dataRoot,
      workspaceId: fixture.workspaceId,
      admission: new FileStorageAdmission(fixture.dataRoot, () => 0n),
      source: Readable.from([Buffer.from(bytes)]),
      byteLength: Buffer.byteLength(bytes),
      contentDigest: sha256(bytes),
    },
    accept
  );
}

async function setupAdminWorkspace() {
  const adminUserId = allocateEntityId('usr');
  const sessionId = allocateEntityId('auth');
  const tokenId = allocateEntityId('tok');
  const fixture = createStorageFixture([adminUserId]);
  fixtures.push(fixture);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  fixture.core
    .prepare(
      `INSERT INTO users (
         id, display_name, email, email_verified, image,
         created_at, updated_at, kind, last_seen_at, status, disabled_at, personal_workspace_id
       ) VALUES (?, 'Admin', 'admin@example.invalid', 1, NULL, ?, ?, 'server', ?, 'active', NULL, ?)`
    )
    .run(adminUserId, nowMs, nowMs, nowIso, fixture.workspaceId);

  const caller: StorageCaller = {
    kind: 'user',
    userId: adminUserId,
    isDeploymentAdministrator: true,
    closed: EMPTY_CLOSED_THREADS,
  };
  const actor: ActorRef = { kind: 'user', id: adminUserId };
  const adminScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, caller);
  const coreScope = workspaceHistory(fixture.dataRoot, fixture.workspaceId, CORE_CALLER);

  const sharedThread = await openThread(adminScope, {
    actor,
    authentication: null,
    userId: adminUserId,
    visibility: 'workspace',
    requestId: randomUUID(),
    name: 'Shared Thread',
  });
  const adminThreadId = allocateEntityId('th');
  await createThread(adminScope, {
    id: adminThreadId,
    owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
    name: 'Administration',
    preview: 'Administration',
    visibility: 'private',
    privateOwnerUserId: adminUserId,
    entryPath: 'administration',
    createdAt: nowIso,
    updatedAt: nowIso,
    status: 'active',
  } as never);

  return {
    fixture,
    adminUserId,
    sessionId,
    tokenId,
    caller,
    actor,
    adminScope,
    coreScope,
    sharedThreadId: sharedThread.id,
    adminThreadId,
  };
}

function makeAuthoredBody(agentId: string): WorkerEnvironmentAuthoredCandidateArtifact {
  return {
    affectedStorage: [],
    configuration: {
      expectedRevision: CONFIG_REV,
      targetGeneration: TARGET_GENERATION,
      dependencies: [],
    },
    declaration: {
      kind: 'reference',
      pullPolicy: 'if-not-present',
      ref: `ghcr.io/openkit/${agentId}:v1`,
    },
    kind: 'worker-environment-authored-candidate',
    replaceNow: null,
    schemaVersion: 1,
    target: { agentId, kind: 'agent' },
  };
}

function makeResolvedBody(
  authoredBody: WorkerEnvironmentAuthoredCandidateArtifact,
  authoredCandidate: {
    readonly artifactId: string;
    readonly artifactVersion: 1;
    readonly contentDigest: string;
  }
): WorkerEnvironmentResolvedCandidateArtifact {
  return {
    affectedStorage: authoredBody.affectedStorage,
    authoredCandidate,
    configuration: authoredBody.configuration,
    image: {
      digest: IMAGE_DIGEST,
      platform: { architecture: 'amd64', os: 'linux' },
      storageLayout: {
        family: 'openkit-worker',
        version: '1',
        uid: 1000,
        gid: 1000,
        workingDirectory: '/workspace',
        targets: [{ target: '/workspace' }],
      },
    },
    kind: 'worker-environment-resolved-candidate',
    replaceNow: authoredBody.replaceNow,
    schemaVersion: 1,
    target: authoredBody.target,
  };
}

interface HeadRow {
  readonly artifact_id: string;
  readonly accepted_version_id: number;
  readonly thread_id: string | null;
  readonly turn_id: string | null;
  readonly reference_id: string | null;
}

describe('artifact publication Audit event (A-EVD-1, A-EVD-4, A-EVD-6, A-EVD-7, A-EVD-8, A-STO-10, A-STO-42)', () => {
  it('writes exactly one content-free artifact.publish event for every accepted version across all 9 paths, and none for excluded paths', async () => {
    const env = await setupAdminWorkspace();
    const {
      fixture,
      adminUserId,
      sessionId,
      tokenId,
      caller,
      actor,
      adminScope,
      coreScope,
      sharedThreadId,
      adminThreadId,
    } = env;
    const workspaceRoot = resolveDataRootPath(fixture.dataRoot, 'workspaces', fixture.workspaceId);
    const contentRoot = contentMount(fixture.dataRoot, {
      kind: 'workspace',
      workspaceId: fixture.workspaceId,
    }).root;
    const forbiddenStrings: string[] = [];

    const sessionAuth = { credentialKind: 'session' as const, credentialId: sessionId };
    const tokenAuth = { credentialKind: 'token' as const, credentialId: tokenId };

    // Path 1: history.artifact.import
    const importTitle = 'Confidential Import Title 901';
    const importBody = 'secret-import-payload-alpha-901';
    forbiddenStrings.push(importTitle, importBody, sha256(importBody));
    const imported = await upload(fixture, importBody, (payloadPath) =>
      importArtifact(adminScope, {
        actor,
        authentication: sessionAuth,
        requestId: randomUUID(),
        title: importTitle,
        mediaType: 'text/plain',
        byteLength: Buffer.byteLength(importBody),
        contentDigest: sha256(importBody),
        payloadPath,
      })
    );

    // Path 2: history.artifact.output (Assistant Turn output)
    const assistantTurnId = allocateEntityId('tu');
    await createTurn(coreScope, {
      turn: {
        id: assistantTurnId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: adminThreadId,
        triggerActor: actor,
        agentId: 'administration',
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Assistant output',
      start: true,
    });
    const outputTitle = 'Confidential Assistant Report 902';
    const outputBody = JSON.stringify({ secret: 'assistant-output-body-902' });
    forbiddenStrings.push(outputTitle, outputBody, contentDigestOf(outputBody));
    const output = await outputArtifact(coreScope, {
      turnId: assistantTurnId,
      requestId: randomUUID(),
      artifactId: allocateEntityId('ar'),
      kind: 'report',
      title: outputTitle,
      content: { format: 'json', body: outputBody },
      authentication: sessionAuth,
    });
    await endTurn(coreScope, assistantTurnId, { outcome: 'completed' });

    // Path 3a: history.artifact.commit v2 of imported file (origin.kind === 'imported' must NOT leak into v2 summary)
    const commitImportedTitle = 'Revised Imported File 903a';
    const commitImportedBody = 'revised-imported-body-903a';
    forbiddenStrings.push(
      commitImportedTitle,
      commitImportedBody,
      contentDigestOf(commitImportedBody)
    );
    await commitArtifactVersion(adminScope, {
      actor,
      authentication: tokenAuth,
      requestId: randomUUID(),
      threadId: sharedThreadId,
      artifactId: imported.artifactId,
      expectedArtifactVersion: 1,
      title: commitImportedTitle,
      summary: 'Human revision of imported file',
      content: { format: 'text', body: commitImportedBody },
    });

    // Path 3b: history.artifact.commit v2 of turn-output report (origin.kind === 'turn-output' must NOT leak into v2 summary)
    const commitOutputTitle = 'Revised Assistant Report 903b';
    const commitOutputBody = JSON.stringify({ revised: 'revised-report-body-903b' });
    forbiddenStrings.push(commitOutputTitle, commitOutputBody, contentDigestOf(commitOutputBody));
    await commitArtifactVersion(adminScope, {
      actor,
      authentication: sessionAuth,
      requestId: randomUUID(),
      threadId: adminThreadId,
      artifactId: output.id,
      expectedArtifactVersion: 1,
      title: commitOutputTitle,
      summary: 'Human revision of report',
      content: { format: 'json', body: commitOutputBody },
    });

    // Path 4: history.artifact.configuration-outcome
    const configTitle = 'Configuration Outcome Secret 904';
    const configBody = JSON.stringify({ applied: 'secret-config-outcome-904' });
    forbiddenStrings.push(configTitle, configBody, contentDigestOf(configBody));
    const configOutcome = await keepConfigurationOutcome(adminScope, {
      actor,
      authentication: tokenAuth,
      requestId: randomUUID(),
      threadId: adminThreadId,
      title: configTitle,
      body: configBody,
    });

    // Path 5: history.worker-tool.artifact-submit
    const workerTurnId = allocateEntityId('tu');
    const workerAgentId = 'worker-agent-audit';
    const workerLaunchId = allocateEntityId('launch');
    const workerCallId = allocateEntityId('cap');
    await createTurn(coreScope, {
      turn: {
        id: workerTurnId,
        owner: { kind: 'workspace', workspaceId: fixture.workspaceId },
        threadId: sharedThreadId,
        triggerActor: actor,
        agentId: workerAgentId,
        error: null,
        configVersion: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
      },
      preview: 'Worker submit',
      start: true,
    });
    const workerTitle = 'Worker Secret Deliverable 905';
    const workerBytes = 'worker-deliverable-body-905';
    const workerArtifactId = allocateEntityId('ar');
    forbiddenStrings.push(workerTitle, workerBytes, sha256(workerBytes));
    await upload(fixture, workerBytes, async (payloadPath) => {
      const target = await workspaceTarget(fixture.dataRoot, fixture.workspaceId, {
        access: 'write',
      });
      await getCoreStorageClient(fixture.dataRoot).write(target, workerToolOperations.ops.submit, {
        workspaceId: fixture.workspaceId,
        caller,
        workspaceRoot,
        threadId: sharedThreadId,
        turnId: workerTurnId,
        agentId: workerAgentId,
        requestId: 'worker-tool-call-non-uuid-905',
        contentRoot,
        launchId: workerLaunchId,
        capabilityCallId: workerCallId,
        artifactId: workerArtifactId,
        kind: 'diff',
        title: workerTitle,
        mediaType: 'text/plain',
        meaning: sha256CanonicalJson({ path: 'patch.diff', kind: 'diff', title: workerTitle }),
        byteLength: Buffer.byteLength(workerBytes),
        contentDigest: sha256(workerBytes),
        payloadPath,
        materialProposal: null,
      });
    });
    await endTurn(coreScope, workerTurnId, { outcome: 'completed' });

    // Path 6: worker-environment acceptPrepare
    const prep1RequestId = randomUUID();
    const authored1 = makeAuthoredBody('env-agent-1');
    const prep1Semantic = {
      administrationThreadId: adminThreadId,
      configuration: authored1.configuration,
      declaration: authored1.declaration,
      mode: 'prepare',
      replaceNow: null,
      requestId: prep1RequestId,
      target: authored1.target,
    };
    const accepted1 = await acceptWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      requestId: prep1RequestId,
      authoredBody: authored1,
      credentialRef: { kind: 'session', id: sessionId },
      semanticInput: prep1Semantic,
    });
    const authored1Ref = {
      artifactId: accepted1.authoredArtifactId,
      artifactVersion: 1 as const,
      contentDigest: contentDigestOf(JSON.stringify(authored1)),
    };

    // Path 7: worker-environment completePrepare
    const resolved1Body = makeResolvedBody(authored1, authored1Ref);
    const completed1 = await completeWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      userId: adminUserId,
      threadId: adminThreadId,
      turnId: accepted1.turnId,
      requestId: prep1RequestId,
      authoredCandidate: authored1Ref,
      resolvedBody: resolved1Body,
    });

    // Path 8: worker-environment recoverPrepare (fresh authored candidate whose resolved artifact is created by recoverPrepare)
    const prep2RequestId = randomUUID();
    const authored2 = makeAuthoredBody('env-agent-2');
    const prep2Semantic = {
      administrationThreadId: adminThreadId,
      configuration: authored2.configuration,
      declaration: authored2.declaration,
      mode: 'prepare',
      replaceNow: null,
      requestId: prep2RequestId,
      target: authored2.target,
    };
    const accepted2 = await acceptWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      requestId: prep2RequestId,
      authoredBody: authored2,
      credentialRef: { kind: 'token', id: tokenId },
      semanticInput: prep2Semantic,
    });
    await endTurn(coreScope, accepted2.turnId, { outcome: 'failed' });
    const authored2Ref = {
      artifactId: workerEnvAuthoredArtifactId(fixture.workspaceId, adminThreadId, prep2RequestId),
      artifactVersion: 1 as const,
      contentDigest: contentDigestOf(JSON.stringify(authored2)),
    };
    const resolved2Body = makeResolvedBody(authored2, authored2Ref);
    const recoverRequestId = randomUUID();
    const recovered2 = await recoverWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      authentication: { credentialKind: 'session', credentialId: sessionId },
      administrationThreadId: adminThreadId,
      requestId: recoverRequestId,
      authoredCandidate: authored2Ref,
      authoredRequestId: prep2RequestId,
      resolvedBody: resolved2Body,
      semanticInput: {
        administrationThreadId: adminThreadId,
        mode: 'recover',
        recoverFrom: authored2Ref,
        requestId: recoverRequestId,
      },
    });
    // Re-running recoverPrepare when the resolved Artifact already exists writes no duplicate event.
    await recoverWorkerEnvironmentPrepareOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      authentication: { credentialKind: 'token', credentialId: tokenId },
      administrationThreadId: adminThreadId,
      requestId: randomUUID(),
      authoredCandidate: authored2Ref,
      authoredRequestId: prep2RequestId,
      resolvedBody: resolved2Body,
      semanticInput: {
        administrationThreadId: adminThreadId,
        mode: 'recover',
        recoverFrom: authored2Ref,
        requestId: randomUUID(),
      },
    });

    // Path 9: worker-environment finishActivate
    const activateRequestId = randomUUID();
    const confirmation = workerEnvironmentActivationConfirmation({
      affectedStorage: [],
      configuration: authored1.configuration,
      replaceNow: null,
      resolvedCandidate: completed1.resolvedCandidate,
      image: resolved1Body.image,
      target: authored1.target,
    });
    const activateRequest: ActivateWorkerEnvironmentRequest = {
      affectedStorage: [],
      configuration: authored1.configuration,
      confirmation,
      replaceNow: null,
      requestId: activateRequestId,
      resolvedCandidate: completed1.resolvedCandidate,
      target: authored1.target,
    };
    const activateResponse: ActivateWorkerEnvironmentResponse = {
      affected: [],
      configuration: {
        revision: sha256('updated-agent-config'),
      },
      replaceNow: null,
      requestId: activateRequestId,
      resolvedCandidate: completed1.resolvedCandidate,
      target: authored1.target,
    };
    await startWorkerEnvironmentActivateOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      threadId: adminThreadId,
      request: activateRequest,
    });
    const activated = await finishWorkerEnvironmentActivateOffMain(fixture.dataRoot, {
      workspaceId: fixture.workspaceId,
      caller,
      authentication: { credentialKind: 'token', credentialId: tokenId },
      threadId: adminThreadId,
      request: activateRequest,
      response: activateResponse,
    });

    // Exclusion 1: artifact.introduce adds a reference Item only, no artifact_version_heads row and no artifact.publish event.
    await introduceArtifact(adminScope, {
      actor,
      requestId: randomUUID(),
      threadId: adminThreadId,
      artifactId: imported.artifactId,
      expectedArtifactVersion: 2,
    });

    // Exclusion 2 (A-EVD-6): staged_workspace_reviews emits workspace.review.stage, not artifact.publish.
    const reviewArtifactId = allocateEntityId('ar');
    const reviewId = 'wsr_review_exclusion_01';
    const changeSetId = 'wcs_review_exclusion_01';
    const inputSnapshotId = 'wis_review_exclusion_01';
    const materializationId = 'wsm_review_exclusion_01';
    const nowIso = new Date().toISOString();
    const wsDb = openWorkspaceDb(fixture.dataRoot, fixture.workspaceId);
    try {
      const reviewTx = {
        get: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).get(...params) as T | undefined,
        all: <T>(sql: string, ...params: unknown[]) =>
          wsDb.sqlite.prepare(sql).all(...params) as T[],
        run: (sql: string, ...params: unknown[]) => wsDb.sqlite.prepare(sql).run(...params),
      };
      recordWorkspaceInputSnapshot(reviewTx, {
        id: inputSnapshotId,
        workspaceId: fixture.workspaceId,
        resourceId: 'work-slot:review-exclusion',
        resourceKind: 'filesystem',
        strategy: 'filesystem',
        pathScope: [],
        writableRoots: [],
        ignoredPaths: [],
        generatedFiles: [],
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        backend: { kind: 'openshell', label: 'NanoHost Sandbox', capabilitySummary: [] },
        createdAt: nowIso,
      });
      recordWorkspaceMaterializationRecord(reviewTx, {
        id: materializationId,
        inputSnapshotId,
        workspaceId: fixture.workspaceId,
        backendKind: 'openshell',
        packageSnapshotId: 'pkg_review_exclusion',
        workerSessionId: 'sbx_review_exclusion',
        strategy: 'filesystem',
        materializedRootRef: 'work-slot://review-exclusion',
        base: { commit: null, contentDigest: 'a'.repeat(40) },
        policyDigest: `sha256:${'0'.repeat(64)}`,
        readinessEvidence: [],
        createdAt: nowIso,
      });
      recordWorkspaceSyncReview(wsDb, {
        item: {
          artifactId: reviewArtifactId,
          changeSet: {
            id: changeSetId,
            materializationRecordId: materializationId,
            inputSnapshotId,
            workspaceId: fixture.workspaceId,
            resourceId: 'work-slot:review-exclusion',
            strategy: 'filesystem',
            base: { commit: null, contentDigest: 'a'.repeat(40) },
            head: { commit: null, contentDigest: 'b'.repeat(40) },
            changedPaths: [{ path: 'README.md', status: 'modified', binary: false }],
            patch: null,
            bundle: null,
            artifactIds: [reviewArtifactId],
            evidenceRefs: [],
            redaction: { status: 'no-sensitive-content-found', notes: [] },
            createdAt: nowIso,
          },
          patchPayload: null,
          review: {
            id: reviewId,
            changeSetId,
            workspaceId: fixture.workspaceId,
            status: 'pending',
            staging: { strategy: 'filesystem_staging', ref: 'review-ref' },
            diffSummary: { filesChanged: 1, additions: 1, deletions: 0 },
            riskSummary: 'Excluded staged review.',
            validation: [],
            actionCenterRowId: `workspace-review:${reviewId}`,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
      });
    } finally {
      wsDb.sqlite.close();
    }

    // Deciding assertion (Addition 2): EVERY row in artifact_version_heads across all 9 paths has
    // EXACTLY ONE matching artifact.publish event in audit_events.
    const heads = fixture.workspace
      .prepare(
        `SELECT artifact_id, accepted_version_id, thread_id, turn_id, reference_id
         FROM artifact_version_heads
         ORDER BY artifact_id, accepted_version_id`
      )
      .all() as HeadRow[];

    // 11 accepted version rows across all 9 paths:
    // Path 1 (imported v1), Path 2 (output v1), Path 3a (imported v2), Path 3b (output v2),
    // Path 4 (configOutcome v1), Path 5 (workerArtifactId v1), Path 6 (authored1 v1 + authored2 v1),
    // Path 7 (completed1 v1), Path 8 (recovered2 v1), Path 9 (activated v1).
    expect(heads.length).toBe(11);
    const expectedPairs = new Set([
      `${imported.artifactId}:1`,
      `${imported.artifactId}:2`,
      `${output.id}:1`,
      `${output.id}:2`,
      `${configOutcome.artifactId}:1`,
      `${workerArtifactId}:1`,
      `${accepted1.authoredArtifactId}:1`,
      `${completed1.resolvedCandidate.artifactId}:1`,
      `${accepted2.authoredArtifactId}:1`,
      `${recovered2.resolvedCandidate.artifactId}:1`,
      `${activated.artifactId}:1`,
    ]);
    expect(new Set(heads.map((h) => `${h.artifact_id}:${h.accepted_version_id}`))).toEqual(
      expectedPairs
    );

    const rawPublishRows = fixture.workspace
      .prepare(
        `SELECT * FROM audit_events WHERE action = 'artifact.publish' ORDER BY resource, resource_revision`
      )
      .all() as Array<Record<string, unknown>>;

    expect(rawPublishRows).toHaveLength(heads.length);
    const parsedEvents = rawPublishRows.map((row) => {
      expect(row.schema_version).toBe(1);
      return readAuditEventRowV1(row);
    });
    const byKey = new Map<string, AuditEvent[]>();
    for (const event of parsedEvents) {
      const key = `${event.resource}:${event.resourceRevision}`;
      const list = byKey.get(key) ?? [];
      list.push(event);
      byKey.set(key, list);
    }

    for (const head of heads) {
      const record = readArtifactVersionRecord(
        workspaceRoot,
        head.artifact_id,
        head.accepted_version_id
      );
      const key = `artifact:${head.artifact_id}:${head.accepted_version_id}`;
      const matching = byKey.get(key) ?? [];
      expect(matching, `expected exactly one artifact.publish event for ${key}`).toHaveLength(1);
      const event = matching[0]!;
      expect(event.id).toBe(
        deriveEntityId('aud', [
          'artifact.publish',
          fixture.workspaceId,
          head.artifact_id,
          String(head.accepted_version_id),
        ])
      );
      expect(event.workspaceId).toBe(fixture.workspaceId);
      expect(event.category).toBe('artifact');
      expect(event.action).toBe('artifact.publish');
      expect(event.resource).toBe(`artifact:${head.artifact_id}`);
      expect(event.resourceRevision).toBe(head.accepted_version_id);
      expect(event.threadId).toBe(head.thread_id);
      expect(event.turnId).toBe(head.turn_id);
      expect(event.itemId).toBe(head.reference_id);
      expect(event.actor).toEqual(record.version.actor);
      expect(event.outcome).toBe('succeeded');
      expect(event.severity).toBe('info');
      expect(event.errorCode).toBeNull();
      // C1: bounded kind-only summary; v1 origin ('imported'/'turn-output') must never appear.
      expect(event.summary).toBe(`Published ${record.artifact.kind} artifact.`);
      expect(event.summary).not.toContain('imported');
      expect(event.summary).not.toContain('turn-output');
      // C4: timestamps match the deciding transaction timestamp (artifact.updatedAt).
      expect(event.createdAt).toBe(record.artifact.updatedAt);
      expect(event.occurredAt).toBe(record.artifact.updatedAt);
    }

    // C2 + C3: verify Agent/Worker lineage columns and authentication across all 9 paths.
    const eventFor = (artifactId: string, version: number) =>
      byKey.get(`artifact:${artifactId}:${version}`)![0]!;

    // Path 1: direct import -> session auth, no Agent/Worker lineage.
    expect(eventFor(imported.artifactId, 1)).toMatchObject({
      authentication: sessionAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    // Path 2: Assistant Turn output -> agentId populated (C2), session auth (C3).
    expect(eventFor(output.id, 1)).toMatchObject({
      authentication: sessionAuth,
      agentId: 'administration',
      launchId: null,
      capabilityCallId: null,
    });
    // Path 3a & 3b: human commits -> credential attributed, no Agent/Worker lineage.
    expect(eventFor(imported.artifactId, 2)).toMatchObject({
      authentication: tokenAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    expect(eventFor(output.id, 2)).toMatchObject({
      authentication: sessionAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    // Path 4: configuration outcome -> token auth, no Agent/Worker lineage.
    expect(eventFor(configOutcome.artifactId, 1)).toMatchObject({
      authentication: tokenAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    // Path 5: Worker tool submission -> agentId + launchId + capabilityCallId populated (C2),
    // non-UUID requestId normalized to null, authentication omitted (C3).
    const workerEvent = eventFor(workerArtifactId, 1);
    expect(workerEvent).toMatchObject({
      agentId: workerAgentId,
      launchId: workerLaunchId,
      capabilityCallId: workerCallId,
      requestId: null,
    });
    expect(workerEvent.authentication).toBeUndefined();
    // Paths 6, 7, 8, 9: Worker environment preparation, completion, recovery, activation -> C3 auth.
    expect(eventFor(accepted1.authoredArtifactId, 1)).toMatchObject({
      authentication: sessionAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    expect(eventFor(completed1.resolvedCandidate.artifactId, 1)).toMatchObject({
      authentication: sessionAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    expect(eventFor(accepted2.authoredArtifactId, 1)).toMatchObject({
      authentication: tokenAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    expect(eventFor(recovered2.resolvedCandidate.artifactId, 1)).toMatchObject({
      authentication: sessionAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });
    expect(eventFor(activated.artifactId, 1)).toMatchObject({
      authentication: tokenAuth,
      agentId: null,
      launchId: null,
      capabilityCallId: null,
    });

    // Exclusions: staged_workspace_reviews emitted workspace.review.stage and zero artifact.publish.
    expect(byKey.get(`artifact:${reviewArtifactId}:1`)).toBeUndefined();
    const reviewAudit = fixture.workspace
      .prepare(
        `SELECT action, resource FROM audit_events WHERE action = 'workspace.review.stage' AND resource = ?`
      )
      .all(`workspace-review:${reviewId}`);
    expect(reviewAudit).toHaveLength(1);

    // A-EVD-4: zero titles, bodies, or content digests leak into any artifact.publish Audit row.
    const serialized = JSON.stringify(rawPublishRows);
    for (const secret of forbiddenStrings) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('writes artifact.publish before moving version files and rolls back cleanly when publication fails (C4)', async () => {
    const { fixture, actor } = await setupAdminWorkspace();
    const workspaceRoot = resolveDataRootPath(fixture.dataRoot, 'workspaces', fixture.workspaceId);
    const artifactId = allocateEntityId('ar');
    const atomicRequestId = randomUUID();
    const at = '2026-12-25T06:00:00.000Z';
    const body = 'atomic-order-check';
    const versionDir = dirname(artifactVersionRecordPath(workspaceRoot, artifactId, 1));

    // Part A: if audit_events write fails, publishVersionDirectory must NOT have moved files to disk.
    const failingAuditTx: StorageWriteTx = {
      get: (sql, ...params) => fixture.workspace.prepare(sql).get(...params) as never,
      all: (sql, ...params) => fixture.workspace.prepare(sql).all(...params) as never,
      run: (sql, ...params) => {
        if (sql.includes('INSERT INTO audit_events')) {
          throw new Error('simulated-audit-insert-failure');
        }
        return fixture.workspace.prepare(sql).run(...params);
      },
    };
    expect(() =>
      acceptArtifactVersion(
        { tx: failingAuditTx, workspaceId: fixture.workspaceId, workspaceRoot },
        {
          record: {
            artifact: {
              id: artifactId,
              workspaceId: fixture.workspaceId,
              threadId: null,
              turnId: null,
              kind: 'report',
              title: 'Atomic Order',
              status: 'ready',
              summary: null,
              version: 1,
              content: { format: 'text', body },
              contentDigest: contentDigestOf(body),
              lastMutationRequestId: atomicRequestId,
              origin: {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: atomicRequestId,
                sourceDigest: contentDigestOf(body),
                actor,
                requestId: atomicRequestId,
                recordedAt: at,
              },
              createdAt: at,
              updatedAt: at,
            },
            version: { actor, threadId: null, turnId: null },
          },
          commandKey: `artifact:${artifactId}:1:audit-fail`,
          inputHash: sha256(body),
          referenceId: null,
        }
      )
    ).toThrow('simulated-audit-insert-failure');
    expect(existsSync(versionDir)).toBe(false);

    // Part B: if publishVersionDirectory fails inside a real transaction, neither artifact_version_heads
    // nor audit_events commits.
    const headsBefore = fixture.workspace
      .prepare(`SELECT COUNT(*) AS count FROM artifact_version_heads`)
      .get() as { count: number };
    const eventsBefore = fixture.workspace
      .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE action = 'artifact.publish'`)
      .get() as { count: number };
    expect(headsBefore).toEqual({ count: 1 });
    expect(eventsBefore).toEqual({ count: 0 });

    const rollbackArtifactId = allocateEntityId('ar');
    const rollbackRequestId = randomUUID();
    let sawHeadInsert = false;
    let sawAuditInsert = false;
    const directTx: StorageWriteTx = {
      get: (sql, ...params) => fixture.workspace.prepare(sql).get(...params) as never,
      all: (sql, ...params) => fixture.workspace.prepare(sql).all(...params) as never,
      run: (sql, ...params) => {
        if (sql.includes('INSERT INTO artifact_version_heads')) sawHeadInsert = true;
        if (sql.includes('INSERT INTO audit_events')) sawAuditInsert = true;
        return fixture.workspace.prepare(sql).run(...params);
      },
    };
    const runRollbackTx = fixture.workspace.transaction(() => {
      acceptArtifactVersion(
        { tx: directTx, workspaceId: fixture.workspaceId, workspaceRoot },
        {
          record: {
            artifact: {
              id: rollbackArtifactId,
              workspaceId: fixture.workspaceId,
              threadId: null,
              turnId: null,
              kind: 'file',
              title: 'Bad Payload Direct',
              status: 'ready',
              summary: null,
              version: 1,
              content: { format: 'file', mediaType: 'text/plain', byteLength: 5 },
              contentDigest: sha256('hello'),
              lastMutationRequestId: rollbackRequestId,
              origin: {
                kind: 'imported',
                sourceKind: 'direct-import',
                sourceId: rollbackRequestId,
                sourceDigest: sha256('hello'),
                actor,
                requestId: rollbackRequestId,
                recordedAt: at,
              },
              createdAt: at,
              updatedAt: at,
            },
            version: { actor, threadId: null, turnId: null },
          },
          commandKey: `artifact:${rollbackArtifactId}:1:publish-fail`,
          inputHash: sha256('hello'),
          referenceId: null,
          payloadPath: join(fixture.dataRoot, 'not-inside-staging.bin'),
        }
      );
    });
    expect(() => runRollbackTx()).toThrow('A file version needs its uploaded original.');
    expect(sawHeadInsert).toBe(true);
    expect(sawAuditInsert).toBe(true);
    expect(
      fixture.workspace
        .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE action = 'artifact.publish'`)
        .get()
    ).toEqual(eventsBefore);
    expect(
      fixture.workspace.prepare(`SELECT COUNT(*) AS count FROM artifact_version_heads`).get()
    ).toEqual(headsBefore);

    await expect(
      importArtifact(
        workspaceHistory(fixture.dataRoot, fixture.workspaceId, {
          kind: 'user',
          userId: actor.id,
          isDeploymentAdministrator: true,
          closed: EMPTY_CLOSED_THREADS,
        }),
        {
          actor,
          requestId: randomUUID(),
          title: 'Bad Payload Path',
          mediaType: 'text/plain',
          byteLength: 5,
          contentDigest: sha256('hello'),
          payloadPath: join(fixture.dataRoot, 'not-inside-staging.bin'),
        }
      )
    ).rejects.toThrow('Control database writer operation failed.');
    expect(
      fixture.workspace
        .prepare(`SELECT COUNT(*) AS count FROM audit_events WHERE action = 'artifact.publish'`)
        .get()
    ).toEqual(eventsBefore);
    expect(
      fixture.workspace.prepare(`SELECT COUNT(*) AS count FROM artifact_version_heads`).get()
    ).toEqual(headsBefore);
  });

  it('replays the same requestId across different credentials of the same person with the same version and one artifact.publish event (Addition 1)', async () => {
    const team = await seedTeam();
    const { dataRoot, workspaceId, administrator, owner } = team;
    const core = await startCore({ dataRoot, mode: 'server', identified: true });

    const issued = ok(
      await core.call(
        'token.create',
        {
          scope: 'workspace',
          workspaceIds: [workspaceId],
          ownerUserId: owner.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const ownerTokenId = issued.record.tokenId as string;
    const ownerToken = { Authorization: `Bearer ${issued.token as string}` };
    const thread = ok(
      await core.call('thread.create', { workspaceId, name: 'Credential Replay' }, owner.session)
    );

    const listPublishEvents = async (): Promise<AuditEvent[]> => {
      const events: AuditEvent[] = [];
      let cursor: string | undefined;
      do {
        const page = ok(
          await core.call(
            'audit.workspace-list',
            { workspaceId, limit: 100, ...(cursor ? { cursor } : {}) },
            owner.session
          )
        );
        for (const event of page.auditEvents as AuditEvent[]) {
          if (event.action === 'artifact.publish') events.push(event);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      return events;
    };

    // 1. artifact.import-inline: session first, then same requestId replayed with access token.
    const importBytes = 'same-request-two-credentials-v1';
    const importReqId = randomUUID();
    const importPayload = {
      workspaceId,
      title: 'Replay File',
      mediaType: 'text/plain',
      byteLength: Buffer.byteLength(importBytes),
      contentDigest: contentDigest(importBytes),
      contentBase64: Buffer.from(importBytes).toString('base64'),
    };
    const firstImport = ok(
      await core.call('artifact.import-inline', importPayload, owner.session, importReqId)
    );
    const replayImport = ok(
      await core.call('artifact.import-inline', importPayload, ownerToken, importReqId)
    );
    expect(replayImport).toEqual(firstImport);
    expect(firstImport.artifactVersion).toBe(1);

    const afterImport = (await listPublishEvents()).filter(
      (event) => event.resource === `artifact:${firstImport.artifactId}`
    );
    expect(afterImport).toHaveLength(1);
    expect(afterImport[0]).toMatchObject({
      action: 'artifact.publish',
      category: 'artifact',
      resource: `artifact:${firstImport.artifactId}`,
      resourceRevision: 1,
      outcome: 'succeeded',
      summary: 'Published file artifact.',
      authentication: {
        credentialKind: 'session',
        credentialId: expect.stringMatching(/^auth_/),
      },
    });

    // 2. artifact.version-commit: access token first, then same requestId replayed with session.
    const commitReqId = randomUUID();
    const commitPayload = {
      workspaceId,
      threadId: thread.id,
      artifactId: firstImport.artifactId,
      expectedArtifactVersion: 1,
      title: 'Replay File v2',
      summary: null,
      content: { format: 'text', body: 'same-request-two-credentials-v2' },
    };
    const firstCommit = ok(
      await core.call('artifact.version-commit', commitPayload, ownerToken, commitReqId)
    );
    const replayCommit = ok(
      await core.call('artifact.version-commit', commitPayload, owner.session, commitReqId)
    );
    expect(replayCommit.artifact).toEqual(firstCommit.artifact);
    expect(firstCommit.artifact.version).toBe(2);

    const afterCommit = (await listPublishEvents()).filter(
      (event) => event.resource === `artifact:${firstImport.artifactId}`
    );
    expect(afterCommit).toHaveLength(2);
    const v2Event = afterCommit.find((event) => event.resourceRevision === 2)!;
    expect(v2Event).toMatchObject({
      action: 'artifact.publish',
      category: 'artifact',
      resource: `artifact:${firstImport.artifactId}`,
      resourceRevision: 2,
      threadId: thread.id,
      outcome: 'succeeded',
      summary: 'Published file artifact.',
      authentication: {
        credentialKind: 'token',
        credentialId: ownerTokenId,
      },
    });

    // 3. File HTTP routes: artifact.import and artifact.version-file-commit via access token.
    const routeBytesV1 = 'file-route-v1-bytes';
    const routeImported = ok(
      await importFile(core, workspaceId, { title: 'Route File', bytes: routeBytesV1 }, ownerToken)
    );
    const routeBytesV2 = 'file-route-v2-bytes';
    const routeCommitReply = await core.request(
      `/api/app/operations/artifact.version-file-commit?${new URLSearchParams({
        workspaceId,
        threadId: thread.id,
        artifactId: routeImported.artifactId,
        expectedArtifactVersion: '1',
        title: 'Route File v2',
        summary: 'null',
        mediaType: 'text/plain',
        byteLength: String(Buffer.byteLength(routeBytesV2)),
        contentDigest: contentDigest(routeBytesV2),
      })}`,
      {
        headers: {
          ...ownerToken,
          'content-type': 'application/octet-stream',
          'x-openkit-request-id': randomUUID(),
        },
        body: routeBytesV2,
      }
    );
    expect(routeCommitReply.status).toBe(201);
    const routeEvents = (await listPublishEvents()).filter(
      (event) => event.resource === `artifact:${routeImported.artifactId}`
    );
    expect(routeEvents.map((event) => event.resourceRevision).sort()).toEqual([1, 2]);
    for (const event of routeEvents) {
      expect(event.authentication).toEqual({
        credentialKind: 'token',
        credentialId: ownerTokenId,
      });
    }
  }, 120_000);
});
