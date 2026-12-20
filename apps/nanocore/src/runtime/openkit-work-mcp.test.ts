// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { allocateEntityId, workspaceIdForOwner } from '@openkit/protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { decideArtifactReview, getArtifactReview } from '../artifact-reviews.js';
import * as threadVisibility from '../auth/thread-visibility.js';
import { disableCanonicalUser } from '../auth/user-lifecycle.js';
import { readDefaultKnowledgeBaseId } from '../config/knowledge-base.js';
import { prepareArtifactSourceInputs } from '../context/artifact-source-files.js';
import { prepareMaterialSourceInput } from '../context/material-source-files.js';
import { prepareTurnFileSourceInputs } from '../context/turn-source-files.js';
import * as visionProcessor from '../context/vision-view.js';
import * as packageOwner from '../context/worker-context-package.js';
import * as contextProjection from '../context/worker-context-projection.js';
import { FsStore } from '../lib/store.js';
import { closeRetrievalServices } from '../retrieval-service.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { FileStorageAdmission } from '../storage/artifacts/file-admission.js';
import { artifactFilePayloadPath } from '../storage/artifacts/file-records.js';
import { shutdownControlStoreWorkerClient } from '../storage/control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb, serverStoragePath } from '../storage/db.js';
import {
  publishImmutableProductJson,
  readImmutableProductJson,
} from '../storage/immutable-content.js';
import { applyMigrations, applyScopedMigrations } from '../storage/migrate.js';
import { nativeProductScope, turnFilePayloadPath } from '../storage/workspace-file-records.js';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createDemoStore } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { serializeKnowledgePageFixture } from '../test-support/knowledge-page.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { testHarnessJoin } from '../test-support/nanohost-harness.js';
import { admitTestNativeEnvironmentForRoot } from '../test-support/native-environment.js';
import { observeRetainedItemBodies } from '../test-support/retained-body-observation.js';
import { sandboxFixture } from '../test-support/sandbox-fixture.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import {
  TEST_CREATE_RECEIPT_STORE_ID,
  TEST_NANOHOST_PHYSICAL_EPOCH,
} from '../test-support/stock-nanohost-peer.js';
import { admitTestWorkerTurn } from '../test-support/thread-session-report.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { publishTestWorkspaceNotebook } from '../test-support/workspace-notebook-publication.js';
import {
  createWorkspaceMaterial,
  getWorkspaceMaterialRevision,
  saveWorkspaceMaterialRevision,
} from '../workspace-materials.js';
import { resolveAgentEnvironmentPackage } from './agent-environment.js';
import {
  dispatchOpenkitWorkTool,
  OPENKIT_WORK_TOOL_DEFINITIONS,
  OPENKIT_WORK_TOOLS,
} from './openkit-work-mcp.js';
import { writeWorkerControlAcceptedRecord } from './worker-control-records.js';
import type { WorkerCredentialCheckValues } from './worker-credential-guard.js';
import { readWorkerRawOutput } from './worker-raw-output.js';

it('advertises the canonical Knowledge and Work Tool projections in their fixed order', () => {
  expect(OPENKIT_WORK_TOOL_DEFINITIONS.map((tool) => tool.name)).toEqual([
    'automation.event-admit',
    'knowledge.ask',
    'knowledge.tell',
    'work.input.request',
    'work.peer.list',
    'work.peer.read',
    'work.source.read',
    'work.source.search',
    'work.source.view',
    'work.artifact.submit',
  ]);
  expect(OPENKIT_WORK_TOOLS.map((tool) => tool.name)).toEqual([
    'automation_event-admit',
    'knowledge_ask',
    'knowledge_tell',
    'work_input_request',
    'work_peer_list',
    'work_peer_read',
    'work_source_read',
    'work_source_search',
    'work_source_view',
    'work_artifact_submit',
  ]);
  const event = OPENKIT_WORK_TOOLS.find((tool) => tool.name === 'automation_event-admit');
  expect(event?.inputSchema.properties).toEqual({
    eventKey: expect.any(Object),
    input: expect.any(Object),
  });
  expect(event?.inputSchema.additionalProperties).toBe(false);
});

/** Creates real canonical owners; the capture double stands outside the Core publication seam. */
async function submissionFixture(turnInputs: Buffer[] = []) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-artifact-submit-'));
  const coreDb = openCoreDb(dataRoot);
  applyMigrations(coreDb);
  const store = await createDemoStore({ dataRoot });

  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    ownerUserId: ensureLocalUser(coreDb),
  });
  const fileAdmission = new FileStorageAdmission(dataRoot, () => 0n);
  const filePayloadPaths = turnInputs.map((bytes, ordinal) => {
    const path = join(dataRoot, `input-${ordinal}`);
    writeFileSync(path, bytes);
    return path;
  });
  const agentSetup = createTestAgentSetup();
  const queued = await store.createTurn(
    'ws_00000000-0000-7000-8000-000000000001',
    'th_00000000-0000-7000-8000-000000000001',
    'Submit a finished file',
    {
      kind: 'user',
      id: 'usr_00000000-0000-7000-8000-000000000001',
    },
    null,
    {
      status: 'pending',
      executorKind: 'worker',
      agentId: agentSetup.manifest.id,
      ...(turnInputs.length
        ? {
            fileInputs: turnInputs.map((bytes, ordinal) => ({
              name: `input-${ordinal}.txt`,
              mediaType: 'text/plain',
              sizeBytes: bytes.length,
              contentDigest: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
            })),
            filePayloadPaths,
            fileWriteAdmission: fileAdmission,
          }
        : {}),
    }
  );
  const native = await admitTestNativeEnvironmentForRoot(coreDb, agentSetup.manifest);
  const environmentPackage = await resolveAgentEnvironmentPackage({
    agentSetup,
    readNanoHostEnvironment: (queryName, params, signal) =>
      native.value.owner.readSnapshot(queryName, params, signal),
    captureCoverage: { scope: 'server', value: 'off' },
    launchId: 'launch_00000000-0000-75c5-83d7-1a74418e3a38',
    triggerActor: queued.triggerActor,
    userId: 'usr_00000000-0000-7000-8000-000000000001',
    backend: { kind: 'openshell' },
    createdAt: '2026-10-05T00:00:00.000Z',
    requestId: 'req_turn_start',
    turn: queued,
    workspaceCwd: '/workspace/output',
    workspaceRoots: [],
  });
  const turn = admitTestWorkerTurn(store, queued, environmentPackage.scope.launchId, {
    environmentPackageSnapshotId: environmentPackage.snapshotId,
  });
  const workspaceDb = openWorkspaceDb(dataRoot, 'ws_00000000-0000-7000-8000-000000000001');
  applyScopedMigrations(workspaceDb);
  onTestFinished(async () => {
    await closeRetrievalServices();
    await shutdownControlStoreWorkerClient();
    workspaceDb.sqlite.close();
    coreDb.sqlite.close();
    rmSync(dataRoot, { recursive: true, force: true });
  });
  const credentialCheckValues: WorkerCredentialCheckValues = {
    sensitiveValues: ['synthetic-injected-secret'],
    loopbackDigests: ['a', 'b'].map((value) =>
      createHash('sha256').update(value.repeat(43)).digest('hex')
    ),
    routeTokenHashes: {
      workerControl: createHash('sha256').update(Buffer.alloc(32, 17)).digest('hex'),
      inference: createHash('sha256').update(Buffer.alloc(32, 34)).digest('hex'),
      capability: createHash('sha256').update(Buffer.alloc(32, 51)).digest('hex'),
    },
  };
  // This is the proposed backend capture dependency, not a simulated publication implementation.
  // It establishes Core semantics only; real NanoHost/helper admission needs separate composition proof.
  const captureArtifact = vi.fn(
    async (_request: {
      packageSnapshotId: string;
      requestId: string;
      path: string;
      maxByteLength: number;
    }) => ({ bytes: Buffer.from('Finished report\n'), credentialCheckValues })
  );
  // Only the external capture is doubled. The actual Core stage, scan and publication owners
  // consume a new stream per capture, so concurrent calls never share a consumed reader.
  const input = {
    coreDb,
    environmentPackage,
    store,
    workspaceDb,
    fileAdmission,
    captureArtifact: async (request: Parameters<typeof captureArtifact>[0]) => {
      const captured = await captureArtifact(request);
      return {
        source: Readable.from([captured.bytes]),
        byteLength: captured.bytes.length,
        contentDigest: `sha256:${createHash('sha256').update(captured.bytes).digest('hex')}`,
        credentialCheckValues: captured.credentialCheckValues,
        remove: async () => {},
      };
    },
  };
  const readBytes = (id: string) => {
    const artifact = store.getArtifact('ws_00000000-0000-7000-8000-000000000001', id);
    expect(artifact.content.format).toBe('file');
    return readFileSync(
      artifactFilePayloadPath(
        join(dataRoot, 'workspaces', 'ws_00000000-0000-7000-8000-000000000001'),
        id,
        artifact.version
      )
    );
  };
  const submit = (requestId = 'req_file_1', overrides: Record<string, unknown> = {}) =>
    dispatchOpenkitWorkTool(input, 'work_artifact_submit', {
      requestId,
      path: '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs/report.md',
      kind: 'report',
      title: 'Report',
      mediaType: 'text/markdown',
      ...overrides,
    });
  const counts = () => ({
    artifacts: store
      .listArtifacts('ws_00000000-0000-7000-8000-000000000001')
      .filter((artifact) => artifact.turnId === turn.id).length,
    references: store
      .listThreadItems(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      )
      .filter((item) => item.type === 'artifact-reference' && item.turnId === turn.id).length,
    reviews: (
      workspaceDb.sqlite.prepare('SELECT count(*) AS n FROM artifact_reviews').get() as {
        n: number;
      }
    ).n,
    receipts: store.listCommandRequests().length,
  });
  return {
    ...input,
    input,
    captureArtifact,
    readBytes,
    submit,
    counts,
    turn,
    dataRoot,
    credentialCheckValues,
  };
}

it('refuses old and unregistered Work spellings before an owner effect', async () => {
  const fixture = await submissionFixture();
  const before = fixture.counts();
  for (const name of [
    'work_submit_artifact',
    'work_request_input',
    'work_read_source',
    'work_search_source',
    'work_view_source',
    'work.artifact.submit',
  ]) {
    await expect(dispatchOpenkitWorkTool(fixture.input, name, {})).rejects.toMatchObject({
      code: 'capability_denied',
    });
  }
  expect(fixture.captureArtifact).not.toHaveBeenCalled();
  expect(fixture.counts()).toEqual(before);
});

it('keeps current Work admission body work flat as irrelevant Item history grows', async () => {
  const samples: { bodies: number; inlineBodies: number; fileBodies: number }[] = [];
  for (const count of [1, 16]) {
    const fixture = await submissionFixture();
    recordCurrentWorkAdmission(fixture);
    const items = [];
    const fileIds = new Set<string>();
    // Small Items stay ordinary inline history; only explicit oversize specimens exercise the
    // current file representation under a public full-history intervention.
    const fileCount = count === 1 ? 1 : 2;
    for (let index = 0; index < count + fileCount; index++) {
      items.push(
        await fixture.store.createItem({
          id: allocateEntityId('it'),
          owner: fixture.turn.owner,
          threadId: fixture.turn.threadId,
          turnId: fixture.turn.id,
          type: 'assistant-message',
          status: 'completed',
          text: index < count ? `Unrelated retained message ${index}` : '.'.repeat(65_537),
          createdAt: fixture.environmentPackage.createdAt,
          completedAt: fixture.environmentPackage.createdAt,
        })
      );
      if (index >= count) fileIds.add(items.at(-1)!.id);
    }
    const observed = { itemIds: new Set(items.map((item) => item.id)), bodies: 0 };
    const bodyObserver = observeRetainedItemBodies(observed);
    try {
      await expect(
        dispatchOpenkitWorkTool(fixture.input, 'work_peer_list', {})
      ).resolves.toMatchObject({
        isError: false,
        structuredContent: { peers: [] },
        content: [{ type: 'text', text: expect.any(String) }],
      });
      await expect(
        dispatchOpenkitWorkTool(fixture.input, 'work_peer_read', { handle: 'unlisted-peer' })
      ).rejects.toMatchObject({ code: 'peer_not_found' });
    } finally {
      bodyObserver.restore();
    }
    samples.push({ bodies: observed.bodies, ...bodyObserver.counts() });

    // A real full-history read must exercise the observer before it can decide cost.
    const control = { ...observed, bodies: 0 };
    const controlObserver = observeRetainedItemBodies(control);
    try {
      expect(fixture.store.getTurnById(fixture.turn.id).items).toEqual(items);
    } finally {
      controlObserver.restore();
    }
    expect(control.bodies).toBeGreaterThanOrEqual(items.length);
    for (const item of items) {
      const body = controlObserver.bodyReads.get(item.id);
      expect(body?.count).toBeGreaterThan(0);
      if (fileIds.has(item.id)) {
        expect(body!.inlineBodies).toBe(0);
        expect(body!.fileBodies).toBe(body!.count);
      } else {
        expect(body!.inlineBodies).toBe(body!.count);
        expect(body!.fileBodies).toBe(0);
      }
    }
    console.info('PERF-READ Work history control', JSON.stringify([...controlObserver.bodyReads]));
    console.info('PERF-READ Work admission', JSON.stringify(samples.at(-1)));
    expect(fixture.captureArtifact).not.toHaveBeenCalled();
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  }
  // R2767 relevant-history reads: unrelated retained bodies cannot increase admission work.
  expect(samples[1]!.bodies).toBeLessThanOrEqual(samples[0]!.bodies);
  expect(samples[1]!.inlineBodies).toBeLessThanOrEqual(samples[0]!.inlineBodies);
  expect(samples[1]!.fileBodies).toBeLessThanOrEqual(samples[0]!.fileBodies);
});

/** Extracts the acknowledged id without inferring successful publication from assistant text. */
function acknowledgedArtifactId(
  result: Awaited<ReturnType<typeof dispatchOpenkitWorkTool>>
): string {
  expect(result.isError).toBe(false);
  const content = result.structuredContent as { artifactId?: unknown };
  expect(content.artifactId).toEqual(expect.any(String));
  return content.artifactId as string;
}

describe('synchronous Worker file submission', () => {
  it('names the binding’s current eligible root and correction after a stale-root submission', async () => {
    const fixture = await submissionFixture();
    const outputs = fixture.environmentPackage.workspace.outputs;
    const eligible = outputs[0]!;
    const staleRoot = '/openkit/sessions/launch_00000000-0000-7000-8000-000000000000/outputs';
    outputs.push(
      {
        ...eligible,
        id: 'unregistered-output',
        path: '/workspace/unregistered',
        registerAsArtifacts: false,
      },
      { ...eligible, id: 'manual-output', path: '/workspace/manual', retention: 'manual' }
    );

    await expect(
      fixture.submit('stale-root', { path: `${staleRoot}/report.md` })
    ).rejects.toMatchObject({
      code: 'invalid_request',
      message: `Choose one canonical file strictly inside an eligible output root. Eligible roots: ${eligible.path}. When the file is outside every eligible root, copy or rewrite it into one exact eligible root and resubmit that path with a new requestId.`,
      status: 400,
    });
    expect(fixture.captureArtifact).not.toHaveBeenCalled();
    const path = `${eligible.path}/report.md`;
    const artifactId = acknowledgedArtifactId(await fixture.submit('current-root', { path }));
    expect(fixture.captureArtifact).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path })
    );
    expect(fixture.readBytes(artifactId)).toEqual(Buffer.from('Finished report\n'));
  });

  it('captures a real finished file from the empty-roots package output and reads back its Artifact', async () => {
    const fixture = await submissionFixture();
    const path = '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs/report.md';
    const localRoot = join(fixture.dataRoot, 'sandbox-output');
    mkdirSync(localRoot);
    writeFileSync(join(localRoot, 'report.md'), '# Session report\n');
    fixture.captureArtifact.mockImplementation(async (request) => {
      expect(request.path).toBe(path);
      return {
        bytes: readFileSync(join(localRoot, 'report.md')),
        credentialCheckValues: fixture.credentialCheckValues,
      };
    });
    const id = acknowledgedArtifactId(await fixture.submit());
    expect(fixture.captureArtifact).toHaveBeenCalledOnce();
    expect(fixture.readBytes(id)).toEqual(Buffer.from('# Session report\n'));
    expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
    await expect(
      fixture.submit('req_undeclared', { path: '/workspace/outputs/report.md' })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      fixture.submit('req_sibling', {
        path: '/openkit/sessions/launch_00000000-0000-7a5a-b02b-c33d9bb7bf5c/outputs/report.md',
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fixture.captureArtifact).toHaveBeenCalledOnce();
  });

  it('advertises work_artifact_submit on the existing work supply', () => {
    expect(OPENKIT_WORK_TOOLS.map((tool) => tool.name)).toContain('work_artifact_submit');
  });

  it('returns an Artifact id only after Artifact, reference, Review and receipt are durable', async () => {
    const fixture = await submissionFixture();
    const id = acknowledgedArtifactId(await fixture.submit());
    expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
    expect(
      fixture.store
        .listArtifacts('ws_00000000-0000-7000-8000-000000000001')
        .find((artifact) => artifact.id === id)
    ).toMatchObject({
      content: { format: 'file', mediaType: 'text/markdown', byteLength: 16 },
      turnId: fixture.turn.id,
      origin: { kind: 'turn-output', requestId: 'req_file_1' },
    });
    expect(getArtifactReview(fixture.workspaceDb, id, 1)).toMatchObject({
      sourceTurnId: fixture.turn.id,
    });
    expect(fixture.store.getTurnById(fixture.turn.id).status).toBe('running');
    // Reopening canonical owners checks persistence rather than just the producer's live indexes.
    const reopened = new FsStore({ dataRoot: fixture.dataRoot });
    expect(
      reopened
        .listArtifacts('ws_00000000-0000-7000-8000-000000000001')
        .map((artifact) => artifact.id)
    ).toContain(id);
    expect(
      reopened.listThreadItems(
        'ws_00000000-0000-7000-8000-000000000001',
        'th_00000000-0000-7000-8000-000000000001'
      )
    ).toContainEqual(expect.objectContaining({ type: 'artifact-reference', artifactId: id }));
    expect(reopened.listCommandRequests()).toContainEqual(
      expect.objectContaining({ requestId: 'req_file_1', response: { kind: 'artifact', id } })
    );
    const reopenedWorkspaceDb = openWorkspaceDb(
      fixture.dataRoot,
      'ws_00000000-0000-7000-8000-000000000001'
    );
    try {
      expect(getArtifactReview(reopenedWorkspaceDb, id, 1)).toMatchObject({
        sourceTurnId: fixture.turn.id,
      });
    } finally {
      reopenedWorkspaceDb.sqlite.close();
    }
  });

  it('replays the same id and immutable bytes without another export', async () => {
    const fixture = await submissionFixture();
    const first = acknowledgedArtifactId(await fixture.submit());
    fixture.captureArtifact.mockResolvedValue({
      bytes: Buffer.from('Changed file'),
      credentialCheckValues: {
        sensitiveValues: [],
        loopbackDigests: ['c', 'd'].map((value) =>
          createHash('sha256').update(value.repeat(43)).digest('hex')
        ),
        routeTokenHashes: {
          workerControl: '1'.repeat(64),
          inference: '2'.repeat(64),
          capability: '3'.repeat(64),
        },
      },
    });
    expect(acknowledgedArtifactId(await fixture.submit())).toBe(first);
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
    expect(fixture.readBytes(first)).toEqual(Buffer.from('Finished report\n'));
  });

  it('conflicts on changed path or metadata under the same accepted request', async () => {
    const fixture = await submissionFixture();
    await fixture.submit();
    await expect(fixture.submit('req_file_1', { title: 'Changed' })).rejects.toMatchObject({
      code: 'idempotency_key_conflict',
    });
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
  });

  it('publishes nothing for a proved missing path and permits a corrected same-Turn call', async () => {
    const fixture = await submissionFixture();
    fixture.captureArtifact.mockRejectedValueOnce(
      Object.assign(new Error('File not found.'), { code: 'artifact_file_missing', status: 400 })
    );
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'artifact_file_missing' });
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
    acknowledgedArtifactId(await fixture.submit('req_file_corrected'));
    expect(fixture.store.getTurnById(fixture.turn.id).status).toBe('running');
  });

  it('rejects reserved imported-history request proof before capture', async () => {
    const fixture = await submissionFixture();
    await expect(fixture.submit('import-lineage:historical')).rejects.toMatchObject({
      code: 'invalid_request',
    });
    expect(fixture.captureArtifact).not.toHaveBeenCalled();
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it('rejects malformed media without capture or publication and permits correction', async () => {
    const fixture = await submissionFixture();
    await expect(
      fixture.submit('req_bad_media', { mediaType: 'image/png; invalid' })
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fixture.captureArtifact).not.toHaveBeenCalled();
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
    acknowledgedArtifactId(await fixture.submit('req_media_corrected'));
  });

  it('rejects an exact injected credential match with no canonical writes', async () => {
    const fixture = await submissionFixture();
    const clean = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    fixture.captureArtifact.mockResolvedValue({
      ...clean,
      bytes: Buffer.from('prefix synthetic-injected-secret suffix'),
    });
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it.each(['literal', 'original-route-hash'])(
    'rejects an injected %s value in persisted submission identity',
    async (kind) => {
      const fixture = await submissionFixture();
      const requestId =
        kind === 'literal'
          ? 'synthetic-injected-secret'
          : Buffer.alloc(32, 51).toString('base64url');
      await expect(fixture.submit(requestId)).rejects.toMatchObject({ code: 'invalid_request' });
      expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
      acknowledgedArtifactId(await fixture.submit('req_safe_identity'));
    }
  );

  it('admits program-produced files independently of the sixteen MiB raw-output allowance', async () => {
    const fixture = await submissionFixture();
    fixture.captureArtifact.mockResolvedValue({
      bytes: Buffer.alloc(8 * 1024 * 1024, 0xff),
      credentialCheckValues: fixture.credentialCheckValues,
    });
    await fixture.submit('file-1');
    await fixture.submit('file-2');
    await fixture.submit('file-3');
    expect(fixture.counts()).toEqual({ artifacts: 3, references: 3, reviews: 3, receipts: 3 });
    expect(fixture.captureArtifact.mock.calls.map(([request]) => request.maxByteLength)).toEqual([
      1_000_000_001, 1_000_000_001, 1_000_000_001,
    ]);
    expect(readWorkerRawOutput(fixture.workspaceDb, fixture.environmentPackage.scope)).toEqual({
      rawOutputBytes: 0,
      exhausted: false,
    });
  });

  it('refuses publication when the current Turn Agent changes during capture', async () => {
    const fixture = await submissionFixture();
    const clean = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    fixture.captureArtifact.mockImplementation(async () => {
      await fixture.store.updateTurn(fixture.turn.id, {
        agentId: 'changed-agent-after-capture',
      });
      return clean;
    });
    await expect(fixture.submit()).rejects.toMatchObject({
      code: 'turn_not_active',
    });
    expect(fixture.store.getTurnById(fixture.turn.id)).toMatchObject({
      status: 'running',
      agentId: 'changed-agent-after-capture',
    });
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });
});

// Owner: synchronous file submission and original-materialization exact-value admission.
describe('submission authority and byte evidence', () => {
  it.each([
    'loopback-inference',
    'loopback-capability',
    'route-workerControl',
    'route-inference',
    'route-capability',
  ])('rejects a %s match with zero publication', async (kind) => {
    const fixture = await submissionFixture();
    const captured = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    const value = kind.startsWith('loopback')
      ? (kind.endsWith('inference') ? 'a' : 'b').repeat(43)
      : Buffer.alloc(
          32,
          kind.endsWith('workerControl') ? 17 : kind.endsWith('inference') ? 34 : 51
        ).toString('base64url');
    fixture.captureArtifact.mockResolvedValue({
      ...captured,
      bytes: Buffer.from(`prefix-${value}-suffix`),
    });
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it.each([
    'loopback-inference',
    'loopback-capability',
    'route-workerControl',
    'route-inference',
    'route-capability',
  ])('fails closed for unavailable %s evidence', async (kind) => {
    const fixture = await submissionFixture();
    const captured = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    if (kind.startsWith('loopback'))
      captured.credentialCheckValues.loopbackDigests[kind.endsWith('inference') ? 0 : 1] = '';
    else
      captured.credentialCheckValues.routeTokenHashes[
        kind.slice(6) as 'workerControl' | 'inference' | 'capability'
      ] = '';
    fixture.captureArtifact.mockResolvedValue(captured);
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'recovery_required' });
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it.each([
    '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs',
    '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs/../report.md',
    '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs//report.md',
  ])('rejects path %s before export', async (path) => {
    const fixture = await submissionFixture();
    await expect(fixture.submit('bad-path', { path })).rejects.toMatchObject({
      code: 'invalid_request',
      message: 'Choose one canonical file strictly inside an eligible output root.',
    });
    expect(fixture.captureArtifact).not.toHaveBeenCalled();
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it.each(['registration', 'retention', 'overlap', 'nested-root-equality'])(
    'rejects %s eligibility before export',
    async (kind) => {
      const fixture = await submissionFixture();
      if (kind === 'registration')
        fixture.environmentPackage.workspace.outputs[0]!.registerAsArtifacts = false;
      if (kind === 'retention')
        fixture.environmentPackage.workspace.outputs[0]!.retention = 'manual';
      if (kind === 'overlap')
        fixture.environmentPackage.workspace.outputs.push({
          ...fixture.environmentPackage.workspace.outputs[0]!,
          id: 'overlap',
        });
      if (kind === 'nested-root-equality')
        fixture.environmentPackage.workspace.outputs.push({
          ...fixture.environmentPackage.workspace.outputs[0]!,
          id: 'nested',
          path: '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs/report.md',
        });
      await expect(fixture.submit()).rejects.toMatchObject({ code: 'invalid_request' });
      expect(fixture.captureArtifact).not.toHaveBeenCalled();
      expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
    }
  );

  it.each(['empty', 'invalid-utf8', 'invalid-json'])(
    'preserves exact arbitrary %s bytes',
    async (kind) => {
      const fixture = await submissionFixture();
      const captured = await fixture.captureArtifact({
        packageSnapshotId: '',
        requestId: '',
        path: '',
        maxByteLength: 0,
      });
      fixture.captureArtifact.mockClear();
      fixture.captureArtifact.mockResolvedValue({
        ...captured,
        bytes:
          kind === 'empty'
            ? Buffer.alloc(0)
            : kind === 'invalid-utf8'
              ? Buffer.from([0xff])
              : Buffer.from('{invalid'),
      });
      const id = acknowledgedArtifactId(
        await fixture.submit('format', {
          mediaType: kind === 'invalid-json' ? 'application/json' : 'application/octet-stream',
        })
      );
      const expected =
        kind === 'empty'
          ? Buffer.alloc(0)
          : kind === 'invalid-utf8'
            ? Buffer.from([0xff])
            : Buffer.from('{invalid');
      expect(fixture.readBytes(id)).toEqual(expected);
      expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
    }
  );

  it('refuses an authority tuple whose receipt is missing without recapture', async () => {
    const fixture = await submissionFixture();
    await fixture.submit();
    fixture.workspaceDb.sqlite.prepare('DELETE FROM idempotency_requests').run();
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'recovery_required' });
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
  });

  it.each(['agentId', 'launchId'] as const)(
    'refuses replay when canonical source %s contradicts the original AEP',
    async (field) => {
      const fixture = await submissionFixture();
      await fixture.submit();
      if (field === 'launchId') {
        const contradictoryId = testEntityId('launch', 'contradictory-source');
        // Inject one lineage fault after the original publication has been acknowledged.
        expect(
          fixture.workspaceDb.sqlite
            .prepare(
              "UPDATE lifecycle_original_commits SET intent_json=json_set(intent_json,'$.launch.launchId',?) WHERE edge_id='T1' AND request_id=?"
            )
            .run(contradictoryId, fixture.turn.id).changes
        ).toBe(1);
        expect(fixture.store.getTurnLineage(fixture.turn)?.launchId).toBe(contradictoryId);
      } else {
        await fixture.store.updateTurn(fixture.turn.id, { [field]: 'contradictory-source' });
      }
      await expect(fixture.submit()).rejects.toMatchObject({ code: 'recovery_required' });
      expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
      expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
    }
  );

  it('refuses a receipt with a missing Review without recapture', async () => {
    const fixture = await submissionFixture();
    await fixture.submit();
    fixture.workspaceDb.sqlite.prepare('DELETE FROM artifact_reviews').run();
    await expect(fixture.submit()).rejects.toMatchObject({ code: 'recovery_required' });
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
  });

  it('admits concurrent independent files whose combined bytes exceed the raw-output allowance', async () => {
    const fixture = await submissionFixture();
    fixture.captureArtifact.mockResolvedValue({
      bytes: Buffer.alloc(8 * 1024 * 1024 + 1, 0xff),
      credentialCheckValues: fixture.credentialCheckValues,
    });
    await Promise.all([fixture.submit('concurrent-1'), fixture.submit('concurrent-2')]);
    expect(fixture.counts()).toEqual({ artifacts: 2, references: 2, reviews: 2, receipts: 2 });
  });

  it('reserves future disk writes before capture and refuses a competing request when capacity is held', async () => {
    const fixture = await submissionFixture();
    const fileAdmission = new FileStorageAdmission(
      fixture.dataRoot,
      () => 0n,
      () => 1_000_065_536n
    );
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstCapture = fixture.captureArtifact.getMockImplementation()!;
    fixture.captureArtifact.mockImplementation(async (request) => {
      await wait;
      return firstCapture(request);
    });
    const submit = (requestId: string) =>
      dispatchOpenkitWorkTool({ ...fixture.input, fileAdmission }, 'work_artifact_submit', {
        requestId,
        path: '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs/report.md',
        kind: 'report',
        title: 'Report',
        mediaType: 'text/markdown',
      });
    const first = submit('capacity-1');
    await expect(submit('capacity-2')).rejects.toMatchObject({
      code: 'storage_capacity_unavailable',
    });
    expect(fixture.captureArtifact).toHaveBeenCalledOnce();
    release();
    await first;
    expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
  });

  it('cancellation after capture publishes nothing', async () => {
    const fixture = await submissionFixture();
    const abort = new AbortController();
    const captured = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    fixture.captureArtifact.mockImplementation(async () => {
      abort.abort();
      return captured;
    });
    await expect(
      dispatchOpenkitWorkTool({ ...fixture.input, signal: abort.signal }, 'work_artifact_submit', {
        requestId: 'cancelled',
        path: '/openkit/sessions/launch_00000000-0000-75c5-83d7-1a74418e3a38/outputs/report.md',
        kind: 'report',
        title: 'Report',
        mediaType: 'text/markdown',
      })
    ).rejects.toBeInstanceOf(Error);
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });
});

describe('submission seals and immutable exact output', () => {
  it('holds Artifact capture while the admitted final-status owner is unavailable', async () => {
    const fixture = await submissionFixture();
    await shutdownControlStoreWorkerClient();
    await expect(fixture.submit()).rejects.toMatchObject({
      code: 'operation_storage_unavailable',
      status: 503,
    });
    expect(fixture.captureArtifact).not.toHaveBeenCalled();
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it('does not publish when accepted final status seals a still-running stored Turn', async () => {
    const fixture = await submissionFixture();
    const captured = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    fixture.captureArtifact.mockImplementation(async () => {
      const sqlite = new Database(serverStoragePath(fixture.dataRoot, 'nanohost'), {
        fileMustExist: true,
      });
      try {
        writeWorkerControlAcceptedRecord(
          { sqlite },
          {
            acceptedAt: '2026-10-05T00:00:01.000Z',
            lineage: {
              ...fixture.environmentPackage.scope,
              packageSnapshotId: fixture.environmentPackage.snapshotId,
            },
            operation: 'final_status',
            record: { sequence: 1, status: 'completed', stopReason: 'completed' },
            recordKey: '1',
            sequence: 1,
          }
        );
      } finally {
        sqlite.close();
      }
      return captured;
    });
    await expect(fixture.submit()).rejects.toMatchObject({
      code: 'turn_not_active',
    });
    expect(fixture.store.getTurnById(fixture.turn.id).status).toBe('running');
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
  });

  it('preserves BOM and exact digest, redacts only the title and replays a decided Review', async () => {
    const fixture = await submissionFixture();
    const captured = await fixture.captureArtifact({
      packageSnapshotId: '',
      requestId: '',
      path: '',
      maxByteLength: 0,
    });
    fixture.captureArtifact.mockClear();
    const bytes = Buffer.from('\uFEFF# Exact unchanged bytes\n');
    fixture.captureArtifact.mockResolvedValue({ ...captured, bytes });
    const overrides = { title: 'synthetic-injected-secret report' };
    const id = acknowledgedArtifactId(await fixture.submit('exact-output', overrides));
    const artifact = fixture.store.getArtifact('ws_00000000-0000-7000-8000-000000000001', id);
    expect(fixture.readBytes(id)).toEqual(bytes);
    expect(artifact.contentDigest).toBe(
      `sha256:${createHash('sha256').update(bytes).digest('hex')}`
    );
    expect(artifact.title).toBe('[redacted] report');
    decideArtifactReview(fixture.workspaceDb, {
      actorId: 'usr_00000000-0000-7000-8000-000000000001',
      actor: { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      artifactContent: null,
      artifactFile: { byteLength: bytes.length, contentDigest: artifact.contentDigest },
      artifactId: id,
      artifactMediaType: 'text/markdown',
      artifactVersion: 1,
      decidedAt: '2026-10-05T01:00:00.000Z',
      decision: 'rejected',
      feedback: null,
      requestId: 'review-file',
    });
    expect(acknowledgedArtifactId(await fixture.submit('exact-output', overrides))).toBe(id);
    expect(getArtifactReview(fixture.workspaceDb, id, 1).decision).toBe('rejected');
    expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
  });
});

describe('submission publication and handled rollback', () => {
  it('publishes the reference and Artifact events only after the complete canonical tuple exists', async () => {
    const fixture = await submissionFixture();
    const events: string[] = [];
    fixture.store.addTurnListener(fixture.turn.id, (event) => {
      events.push(event.event);
      expect(fixture.counts()).toEqual({ artifacts: 1, references: 1, reviews: 1, receipts: 1 });
    });
    const id = acknowledgedArtifactId(await fixture.submit());
    expect(events).toEqual(['item.created', 'item.completed', 'artifact.created']);
    const sequence = fixture.store.getTurnEvents(fixture.turn.id).map((event) => event.sequence);
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
    expect(acknowledgedArtifactId(await fixture.submit())).toBe(id);
    expect(events).toHaveLength(3);
  });

  it('removes the new reference revision as well as Artifact authority when receipt persistence fails', async () => {
    const fixture = await submissionFixture();
    await fixture.store.createItem({
      id: 'it_00000000-0000-767c-97eb-d0af46940f44',
      type: 'assistant-message',
      status: 'completed',
      text: 'Keep existing history.',
      owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
      threadId: 'th_00000000-0000-7000-8000-000000000001',
      turnId: fixture.turn.id,
      createdAt: '2026-10-05T00:00:00.000Z',
      completedAt: '2026-10-05T00:00:00.000Z',
    });
    await shutdownControlStoreWorkerClient();
    const scope = nativeProductScope(fixture.dataRoot, fixture.turn.owner);
    const entries = () =>
      fixture.workspaceDb.sqlite
        .prepare('SELECT * FROM control_product_entries WHERE turn_id=? ORDER BY kind,sequence')
        .all(fixture.turn.id);
    const prior = fixture.workspaceDb.sqlite
      .prepare(
        "SELECT sequence,content_json FROM control_product_entries WHERE kind='item' AND id=?"
      )
      .get('it_00000000-0000-767c-97eb-d0af46940f44') as {
      sequence: number;
      content_json: string;
    };
    const annotated = {
      ...(readImmutableProductJson(
        scope.contentMount,
        scope.owner,
        JSON.parse(prior.content_json)
      ) as Record<string, unknown>),
      futureExtension: { retained: true },
    };
    const content = await publishImmutableProductJson(
      scope.contentMount,
      scope.owner,
      join(fixture.dataRoot, 'workspaces', fixture.workspaceDb.workspaceId, 'runtime', 'staging'),
      annotated
    );
    // Seed a descriptive addition with new immutable bytes before its stopped SQL reference.
    expect(
      fixture.workspaceDb.sqlite
        .prepare(
          "UPDATE control_product_entries SET content_json=? WHERE turn_id=? AND kind='item' AND sequence=?"
        )
        .run(JSON.stringify(content), fixture.turn.id, prior.sequence).changes
    ).toBe(1);
    const priorEntries = entries();
    const priorPath = join(scope.contentMount.root, content.reference.locator.path);
    const priorBytes = readFileSync(priorPath);
    fixture.workspaceDb.sqlite.exec(
      "CREATE TRIGGER refuse_submission_receipt BEFORE INSERT ON idempotency_requests WHEN NEW.command_name='artifact.submit' BEGIN SELECT RAISE(ABORT, 'private receipt failure'); END"
    );
    await openAdmittedTestNanoHost(fixture.coreDb);
    await expect(fixture.submit()).rejects.toMatchObject({
      code: 'constraint',
      commit: 'not-committed',
    });
    await shutdownControlStoreWorkerClient();
    expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
    expect(entries()).toEqual(priorEntries);
    expect(readFileSync(priorPath)).toEqual(priorBytes);
    expect(readImmutableProductJson(scope.contentMount, scope.owner, content)).toMatchObject({
      futureExtension: { retained: true },
    });
    const reopened = new FsStore({ dataRoot: fixture.dataRoot });
    expect(
      reopened
        .listArtifacts('ws_00000000-0000-7000-8000-000000000001')
        .filter((artifact) => artifact.turnId === fixture.turn.id)
    ).toHaveLength(0);
    expect(
      reopened
        .listThreadItems(
          'ws_00000000-0000-7000-8000-000000000001',
          'th_00000000-0000-7000-8000-000000000001'
        )
        .filter((item) => item.turnId === fixture.turn.id && item.type === 'artifact-reference')
    ).toHaveLength(0);
    expect(fixture.store.getTurnEvents(fixture.turn.id)).toHaveLength(0);
    fixture.workspaceDb.sqlite.exec('DROP TRIGGER refuse_submission_receipt');
    await openAdmittedTestNanoHost(fixture.coreDb);
    acknowledgedArtifactId(await fixture.submit('corrected-after-io'));
  });
});

/** Produces a small text PDF with exact xref offsets for the actual source consumer. */
function createPdfFixture(pages: readonly string[]): Buffer {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const page of pages) {
    const stream = `BT /F1 12 Tf 72 720 Td (${page}) Tj ET\n`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${objects.length + 2} 0 R >>`
    );
    objects.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
  }
  let text = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(text));
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(text);
  text += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`)
    .join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(text);
}

it('dispatches bounded source reads and refuses a path outside the accepted Turn inventory', async () => {
  const fixture = await submissionFixture();
  await expect(
    dispatchOpenkitWorkTool(fixture.input, 'work_source_read', {
      path: 'sources/artifacts/not-selected/1.txt',
      mode: 'read',
    })
  ).resolves.toMatchObject({
    isError: false,
    structuredContent: { status: 'unavailable' },
  });
  expect(OPENKIT_WORK_TOOLS.map((tool) => tool.name)).toContain('work_source_read');
  expect(fixture.counts()).toEqual({ artifacts: 0, references: 0, reviews: 0, receipts: 0 });
});

/** The current Work tools admit only a Turn that still has its scheduler lineage. */
function recordCurrentWorkAdmission(fixture: Awaited<ReturnType<typeof submissionFixture>>) {
  const { scope } = fixture.environmentPackage;
  const entry = createSchedulerAdmissionEntry(fixture.coreDb, {
    backendId: 'nanohost',
    queueEntryId: 'queue_source_read',
    requestId: scope.requestId,
    triggerActor: scope.triggerActor,
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    inputRef: schedulerFixtureInput(scope.workspaceId, scope.turnId, 'Read source'),
    requestedAgentId: fixture.environmentPackage.agent.agentId,
  });
  const attemptId = allocateEntityId('attempt');
  recordTestExecutionAttempt(fixture.coreDb, {
    entry,
    attemptId,
    launchId: scope.launchId,
    inputRef: fixture.environmentPackage.snapshotId,
    bindingRef: 'binding_source_read',
    sessionCompatibilityKey: 'fixture-compatibility',
    now: () => new Date().toISOString(),
  });
  return attemptId;
}

/** Captures an actual Artifact, processes and publishes its real snapshot bytes, and supplies only S39's independently verified trace result. Current scheduler, actor, source and receiving-audience checks stay real. */
async function sourceToolFixture(
  bytes: Buffer,
  mediaType: string,
  withKnowledge = false,
  turnInputs: Buffer[] = []
) {
  const fixture = await submissionFixture(turnInputs);
  ensureLocalUser(fixture.coreDb);
  recordWorkspaceOwnerMembership({
    coreDb: fixture.coreDb,
    ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
  });
  fixture.captureArtifact.mockResolvedValue({
    bytes: Buffer.from(bytes),
    credentialCheckValues: fixture.credentialCheckValues,
  });
  const artifactId = acknowledgedArtifactId(await fixture.submit('req_source_tool', { mediaType }));
  const artifact = fixture.store.getArtifact('ws_00000000-0000-7000-8000-000000000001', artifactId);
  const workspaceRoot = join(
    fixture.dataRoot,
    'workspaces',
    'ws_00000000-0000-7000-8000-000000000001'
  );
  const sourceFiles = await prepareArtifactSourceInputs({
    workspaceRoot,
    artifacts: [artifact],
    admission: fixture.fileAdmission,
    assertCurrent: (selected) => {
      expect(selected).toEqual(
        fixture.store.getArtifact('ws_00000000-0000-7000-8000-000000000001', artifactId)
      );
    },
  });
  const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
  const userId = 'usr_00000000-0000-7000-8000-000000000001';
  const knowledgeContent = serializeKnowledgePageFixture(
    {
      title: 'Pinned source',
      content: 'Exact selected Notebook body.\n'.repeat(80),
      sourceReferences: [],
      createdAt: '2026-10-17T00:00:00.000Z',
      updatedAt: '2026-10-17T00:00:00.000Z',
    },
    { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) }
  );
  const publishKnowledge = async (content: string) =>
    (
      await publishTestWorkspaceNotebook({
        dataRoot: fixture.dataRoot,
        workspaceId,
        coreDb: fixture.coreDb,
        store: fixture.store,
        userId,
        changes: { 'selected.md': content },
      })
    ).notebookRevision;
  const notebookRevision = withKnowledge ? await publishKnowledge(knowledgeContent) : undefined;
  const knowledgeDigest = `sha256:${createHash('sha256').update(knowledgeContent).digest('hex')}`;
  const deliveredContent = knowledgeContent.slice(0, 2048);
  const requestItemId = allocateEntityId('it');
  const files = packageOwner.createWorkerContextPackageFiles({
    workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    threadId: 'th_00000000-0000-7000-8000-000000000001',
    turnId: fixture.turn.id,
    workerRequestItemId: requestItemId,
    workerRequestBytes: 'Inspect selected sources',
    includedItemIds: [requestItemId],
    contextBudgetTokens: 4096,
    materialSelections: [],
    sourceFiles,
    knowledgeSelections: notebookRevision
      ? [
          {
            knowledgeBaseId: readDefaultKnowledgeBaseId({
              dataRoot: fixture.dataRoot,
              scope: { kind: 'workspace', workspaceId: workspaceIdForOwner(fixture.turn.owner) },
            }),
            knowledgePageId: 'selected',
            notebookRevision,
            content: knowledgeContent,
            contentDigest: knowledgeDigest,
            sourceRefs: [],
            deliveredContent,
            projection: {
              kind: 'excerpt',
              sourceRevision: notebookRevision,
              representationId: 'original-utf8',
              representationDigest: knowledgeDigest,
              representationByteLength: Buffer.byteLength(knowledgeContent),
              deliveredDigest: `sha256:${createHash('sha256').update(deliveredContent).digest('hex')}`,
              ranges: [{ start: 0, end: 2048 }],
              byteLength: 2048,
              truncated: true,
              availability: 'incomplete',
            },
          },
        ]
      : [],
  });
  await packageOwner.writeWorkerContextPackageFiles(workspaceRoot, files, {
    admission: fixture.fileAdmission,
  });
  const source = files.sourceFiles![0]!;
  const { scope } = fixture.environmentPackage;
  recordCurrentWorkAdmission(fixture);
  const trace = {
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    turnId: scope.turnId,
    launchId: scope.launchId,
    packageSnapshotId: fixture.environmentPackage.snapshotId,
    sourceFiles: [source],
    knowledgeSelections: files.knowledgeSelections,
  } as packageOwner.WorkerContextPackageTrace;
  const proof = vi
    .spyOn(contextProjection, 'readCurrentWorkerContextTrace')
    .mockResolvedValue(trace);
  onTestFinished(() => proof.mockRestore());
  return {
    ...fixture,
    artifactId,
    source,
    trace,
    packagePath: source.packagePath,
    proof,
    knowledge: files.knowledgeSelections[0],
    knowledgeContent,
    notebookRevision,
    publishKnowledge,
  };
}

it('returns an actual cropped selected image through standard MCP carriage and withholds it after post-process revocation', async () => {
  const original = createCanvas(16, 8);
  const drawing = original.getContext('2d');
  drawing.fillStyle = '#ff0000';
  drawing.fillRect(0, 0, 8, 8);
  drawing.fillStyle = '#0000ff';
  drawing.fillRect(8, 0, 8, 8);
  const bytes = await original.encode('png');
  const f = await sourceToolFixture(bytes, 'image/png');
  const stagingRoot = join(f.dataRoot, 'workspaces', '.staging');
  const stagingBaseline = readdirSync(stagingRoot).sort();
  expect(stagingBaseline.some((name) => name.startsWith('vision-view-'))).toBe(false);
  const args = { path: f.packagePath, crop: { left: 8, top: 0, width: 8, height: 8 } };
  const result = await dispatchOpenkitWorkTool(f.input, 'work_source_view', args);
  expect(result).not.toHaveProperty('structuredContent');
  expect(result.isError).toBe(false);
  const image = result.content.find((block) => block.type === 'image');
  const text = result.content.find((block) => block.type === 'text');
  if (!image || image.type !== 'image' || !text || text.type !== 'text')
    throw new Error('Expected standard text and image carrier.');
  expect(image.mimeType).toBe('image/jpeg');
  const delivered = Buffer.from(image.data, 'base64');
  const metadata = JSON.parse(text.text);
  expect(metadata).toMatchObject({
    status: 'available',
    source: { originalDigest: f.source.originalDigest, byteLength: bytes.length },
    originalDimensions: { width: 16, height: 8, frames: 1 },
    crop: args.crop,
    page: null,
    coordinateSpace: 'image-pixels',
    delivered: {
      width: 8,
      height: 8,
      digest: `sha256:${createHash('sha256').update(delivered).digest('hex')}`,
    },
    processor: { id: 'node-canvas-vision-v1' },
  });
  const decoded = await loadImage(delivered);
  const viewed = createCanvas(8, 8);
  viewed.getContext('2d').drawImage(decoded, 0, 0);
  const pixel = viewed.getContext('2d').getImageData(4, 4, 1, 1).data;
  expect(pixel[2]).toBeGreaterThan(240);
  expect(pixel[0]).toBeLessThan(15);
  expect(delivered.length).toBeLessThanOrEqual(262_144);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
  const afterSuccess = readdirSync(stagingRoot).sort();
  expect(afterSuccess).toEqual(stagingBaseline);
  expect(afterSuccess.some((name) => name.startsWith('vision-view-'))).toBe(false);
  const processActual = visionProcessor.processVisionView;
  const revoke = vi
    .spyOn(visionProcessor, 'processVisionView')
    .mockImplementation(async (input) => {
      const view = await processActual(input);
      expect(view.status).toBe('available');
      const revoked = f.coreDb.sqlite.transaction(() =>
        disableCanonicalUser(f.coreDb, 'usr_00000000-0000-7000-8000-000000000001')
      )();
      expect(revoked?.changed).toBe(true);
      return view;
    });
  onTestFinished(() => revoke.mockRestore());
  const denied = await dispatchOpenkitWorkTool(f.input, 'work_source_view', args);
  expect(denied.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(denied.content.some((block) => block.type === 'image')).toBe(false);
  expect(JSON.stringify(denied)).not.toContain(f.artifactId);
  expect(JSON.stringify(denied)).not.toContain(f.source.originalDigest);
  const afterDenied = readdirSync(stagingRoot).sort();
  expect(afterDenied).toEqual(stagingBaseline);
  expect(afterDenied.some((name) => name.startsWith('vision-view-'))).toBe(false);
}, 45_000);

it.each(['source visibility', 'destination audience'] as const)(
  'refuses %s before reading the retained Artifact original',
  async (guard) => {
    const f = await sourceToolFixture(Buffer.from('Private original bytes.\n'), 'text/plain');
    const denied = vi
      .spyOn(
        threadVisibility,
        guard === 'source visibility' ? 'isArtifactVisible' : 'canDiscloseThreadToAudience'
      )
      .mockReturnValue(false);
    const readVersion = vi.spyOn(f.store, 'getArtifactVersion');
    onTestFinished(() => {
      denied.mockRestore();
      readVersion.mockRestore();
    });
    const result = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
      path: f.packagePath,
      mode: 'read',
    });
    expect(result.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
    expect(denied).toHaveBeenCalled();
    expect(readVersion).not.toHaveBeenCalled();
  }
);

it('reads current exact original bytes through the real dispatcher and withholds them after current user access is revoked', async () => {
  const fixture = await sourceToolFixture(Buffer.from('Finished report\n'), 'text/plain');
  const { packagePath, proof, artifactId } = fixture;
  const result = await dispatchOpenkitWorkTool(fixture.input, 'work_source_read', {
    path: packagePath,
    mode: 'read',
  });
  expect(result.structuredContent).toMatchObject({
    status: 'ready',
    text: 'Finished report\n',
    eof: true,
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
  expect(proof).toHaveBeenCalledOnce();
  const unselected = await dispatchOpenkitWorkTool(fixture.input, 'work_source_read', {
    path: `${packagePath}/not-selected`,
    mode: 'read',
  });
  expect(unselected.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(JSON.stringify(unselected)).not.toContain('Finished report');
  expect(proof).toHaveBeenCalledTimes(2);
  fixture.coreDb.sqlite.transaction(() => {
    disableCanonicalUser(fixture.coreDb, 'usr_00000000-0000-7000-8000-000000000001');
  })();
  const denied = await dispatchOpenkitWorkTool(fixture.input, 'work_source_read', {
    path: packagePath,
    mode: 'read',
  });
  expect(denied.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(JSON.stringify(denied)).not.toContain(artifactId);
  expect(JSON.stringify(denied)).not.toContain('Finished report');
  expect(proof).toHaveBeenCalledTimes(2);
});

it('continues selected Knowledge at its actual commit after later publication and refuses revoked access', async () => {
  const f = await sourceToolFixture(Buffer.from('Artifact fixture'), 'text/plain', true);
  const path = f.knowledge!.packagePath;
  const processor = vi.spyOn(visionProcessor, 'processVisionView');
  onTestFinished(() => processor.mockRestore());
  const viewed = await dispatchOpenkitWorkTool(f.input, 'work_source_view', { path });
  expect(viewed.structuredContent).toEqual({ status: 'unavailable', reason: 'unsupported' });
  expect(viewed.content.some((block) => block.type === 'image')).toBe(false);
  expect(processor).not.toHaveBeenCalled();
  const searched = await dispatchOpenkitWorkTool(f.input, 'work_source_search', {
    path,
    query: 'Exact',
  });
  expect(searched.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  const preview = await dispatchOpenkitWorkTool(f.input, 'work_source_read', { path });
  const page = preview.structuredContent as {
    status: string;
    text: string;
    cursor: unknown;
    identity: { revision: string };
  };
  expect(page.status).toBe('ready');
  expect(page.identity.revision).toBe(f.notebookRevision);
  expect(f.knowledgeContent.startsWith(page.text)).toBe(true);
  expect(page.cursor).toBeTruthy();
  await f.publishKnowledge(
    f.knowledgeContent.replace('Exact selected Notebook body.', 'Later current Notebook body.')
  );
  const continued = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path,
    mode: 'read',
    cursor: page.cursor,
  });
  expect(continued.structuredContent).toMatchObject({
    status: 'ready',
    identity: { revision: f.notebookRevision },
  });
  expect(JSON.stringify(continued)).toContain('Exact selected Notebook body.');
  expect(JSON.stringify(continued)).not.toContain('Later current Notebook body.');
  const unselected = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: 'knowledge/pages/not-selected.md',
  });
  expect(unselected.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  f.coreDb.sqlite.transaction(() => {
    disableCanonicalUser(f.coreDb, 'usr_00000000-0000-7000-8000-000000000001');
  })();
  const denied = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path,
    mode: 'read',
    cursor: page.cursor,
  });
  expect(denied.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(JSON.stringify(denied)).not.toContain(f.notebookRevision);
  expect(JSON.stringify(denied)).not.toContain('Exact selected');
});

it('searches only the selected current exact PDF text through the real Worker Tool and kernel', async () => {
  const f = await sourceToolFixture(
    createPdfFixture(['first page', 'second needle']),
    'application/pdf'
  );
  expect(f.source.projection.pdfTextLayer).toBeDefined();
  Object.assign(f.source.projection.pdfTextLayer!.processor, {
    annotation: 'Descriptive metadata',
  });
  const read = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: f.packagePath,
    mode: 'read',
  });
  expect(read.structuredContent).toMatchObject({
    status: 'ready',
    eof: true,
    coverage: { kind: 'pdf-text-layer', complete: true },
  });
  expect(JSON.stringify(read)).toContain('second needle');
  const stagingRoot = join(f.dataRoot, 'workspaces', '.staging');
  const before = readdirSync(stagingRoot).sort();
  const result = await dispatchOpenkitWorkTool(f.input, 'work_source_search', {
    path: f.packagePath,
    mode: 'exact',
    query: 'needle',
  });
  expect(result.structuredContent).toMatchObject({
    status: 'ready',
    result: {
      hits: [
        {
          digest: f.source.originalDigest.slice(7),
          representation_digest: f.source.projection.representationDigest.slice(7),
          locator: {
            kind: 'text',
            original: `${JSON.stringify(f.source.source.reference)}#page=2`,
          },
        },
      ],
    },
  });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(512 * 1024);
  expect(readdirSync(stagingRoot).sort()).toEqual(before);
  const repeated = await dispatchOpenkitWorkTool(f.input, 'work_source_search', {
    path: f.packagePath,
    mode: 'exact',
    query: 'needle',
  });
  expect(repeated.structuredContent).toMatchObject({
    status: 'ready',
    result: { hits: [{ digest: f.source.originalDigest.slice(7) }] },
  });
  expect(readdirSync(stagingRoot).sort()).toEqual(before);
  const denied = await dispatchOpenkitWorkTool(f.input, 'work_source_search', {
    path: `${f.packagePath}/unselected`,
    query: 'needle',
  });
  expect(denied.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
  expect(JSON.stringify(denied)).not.toContain(f.artifactId);
}, 30_000);

it('refuses changed or missing canonical original bytes without using delivered package bytes', async () => {
  const f = await sourceToolFixture(Buffer.from('Exact admitted original\n'), 'text/plain');
  const path = artifactFilePayloadPath(
    join(f.dataRoot, 'workspaces', workspaceIdForOwner(f.turn.owner)),
    f.artifactId,
    1
  );
  writeFileSync(path, Buffer.alloc(f.source.byteLength, 0x78));
  for (const tool of ['work_source_read', 'work_source_search', 'work_source_view']) {
    const result = await dispatchOpenkitWorkTool(f.input, tool, {
      path: f.packagePath,
      query: 'original',
    });
    expect(result.structuredContent).toMatchObject({ status: 'unavailable' });
    expect(JSON.stringify(result)).not.toContain('original bytes');
    expect(JSON.stringify(result)).not.toContain(f.source.originalDigest);
  }
  rmSync(path);
  const missing = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: f.packagePath,
  });
  expect(missing.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
});

it('reads the selected retained Artifact version after the current metadata head advances', async () => {
  const f = await sourceToolFixture(Buffer.from('Selected version\n'), 'text/plain');
  f.store.getArtifact(workspaceIdForOwner(f.turn.owner), f.artifactId).version += 1;
  const result = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: f.packagePath,
  });
  expect(result.structuredContent).toMatchObject({
    status: 'ready',
    identity: {
      revision: '1',
      originalDigest: `sha256:${createHash('sha256').update('Selected version\n').digest('hex')}`,
    },
    text: 'Selected version\n',
    eof: true,
  });
});

it('rejects a regenerated PDF representation when the captured recipe differs', async () => {
  const f = await sourceToolFixture(createPdfFixture(['exact needle']), 'application/pdf');
  f.source.projection.pdfTextLayer!.processor.weavonVersion = 'changed-captured-recipe';
  for (const tool of ['work_source_read', 'work_source_search']) {
    const result = await dispatchOpenkitWorkTool(f.input, tool, {
      path: f.packagePath,
      query: 'needle',
    });
    expect(result.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
    expect(JSON.stringify(result)).not.toContain('needle');
  }
}, 30_000);

it('reads the exact immutable Material revision after a later canonical save', async () => {
  const f = await sourceToolFixture(Buffer.from('Other source'), 'text/plain');
  const actor = { kind: 'user' as const, id: 'usr_00000000-0000-7000-8000-000000000001' };
  const acceptedAt = '2026-10-18T00:00:00.000Z';
  const { materialId } = createWorkspaceMaterial(f.workspaceDb, {
    actor,
    acceptedAt,
    requestId: 'create-selected-material',
    title: 'Selected Material',
    kind: 'text',
    sensitivity: 'internal',
  });
  const content = 'Exact selected immutable Material\n';
  const contentDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const { revisionId } = saveWorkspaceMaterialRevision(f.workspaceDb, {
    actor,
    acceptedAt,
    materialId,
    requestId: 'save-selected-material',
    expectedRevisionId: null,
    content,
    contentDigest,
  });
  const revision = getWorkspaceMaterialRevision(f.workspaceDb, materialId, revisionId);
  const prepared = await prepareMaterialSourceInput({
    workspaceId: workspaceIdForOwner(f.turn.owner),
    selection: {
      ...revision,
      sensitivity: 'internal',
      inclusionReason: 'thread_binding',
      bindingMutationRequestId: 'selected-binding',
    },
    assertCurrent() {},
  });
  f.proof.mockResolvedValue({
    ...f.trace,
    sourceFiles: [
      packageOwner.WorkerContextPackageManifestSchema.shape.sourceFiles
        .unwrap()
        .element.parse(prepared.source),
    ],
    materialSelections: [
      {
        ...prepared.selection,
        sensitivity: 'internal',
        sensitivityDecision: 'included',
        packagePath: prepared.source.packagePath,
      },
    ],
  });
  const later = 'Later current Material body\n';
  saveWorkspaceMaterialRevision(f.workspaceDb, {
    actor,
    acceptedAt,
    materialId,
    requestId: 'save-later-material',
    expectedRevisionId: revisionId,
    content: later,
    contentDigest: `sha256:${createHash('sha256').update(later).digest('hex')}`,
  });
  const result = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: prepared.source.packagePath,
    mode: 'read',
  });
  expect(result.structuredContent).toMatchObject({
    status: 'ready',
    text: content,
    identity: { revision: revisionId },
  });
  expect(JSON.stringify(result)).not.toContain(later);
});

it('reads the selected canonical Turn input ordinal when an unrelated original is missing', async () => {
  const f = await sourceToolFixture(Buffer.from('Other source'), 'text/plain', false, [
    Buffer.from('Unrelated input'),
    Buffer.from('Exact ordinal one\n'),
  ]);
  const workspaceRoot = join(f.dataRoot, 'workspaces', workspaceIdForOwner(f.turn.owner));
  const source = (
    await prepareTurnFileSourceInputs({
      workspaceRoot,
      turn: f.store.getTurnById(f.turn.id),
      onlyOrdinal: 1,
      assertCurrent() {},
    })
  )[0]!;
  f.proof.mockResolvedValue({
    ...f.trace,
    sourceFiles: [
      packageOwner.WorkerContextPackageManifestSchema.shape.sourceFiles
        .unwrap()
        .element.parse(source),
    ],
  });
  rmSync(turnFilePayloadPath(workspaceRoot, f.turn.threadId, f.turn.id, 0));
  const result = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: source.packagePath,
    mode: 'read',
  });
  expect(result.structuredContent).toMatchObject({
    status: 'ready',
    text: 'Exact ordinal one\n',
    identity: { revision: '1' },
  });
  rmSync(turnFilePayloadPath(workspaceRoot, f.turn.threadId, f.turn.id, 1));
  const missing = await dispatchOpenkitWorkTool(f.input, 'work_source_read', {
    path: source.packagePath,
  });
  expect(missing.structuredContent).toEqual({ status: 'unavailable', reason: 'unavailable' });
});

it('withholds a vision image after same-size canonical original corruption', async () => {
  const bytes = await createCanvas(2, 2).encode('png');
  const f = await sourceToolFixture(bytes, 'image/png');
  const path = artifactFilePayloadPath(
    join(f.dataRoot, 'workspaces', workspaceIdForOwner(f.turn.owner)),
    f.artifactId,
    1
  );
  writeFileSync(path, Buffer.alloc(bytes.length));
  const result = await dispatchOpenkitWorkTool(f.input, 'work_source_view', {
    path: f.packagePath,
  });
  expect(result.structuredContent).toMatchObject({ status: 'unavailable' });
  expect(result.content.some((block) => block.type === 'image')).toBe(false);
  expect(JSON.stringify(result)).not.toContain(f.source.originalDigest);
});

it('projects only current same-Sandbox peers through nanohost.worker-peers without changing peer records', async () => {
  const f = await submissionFixture();
  const callerAttemptId = recordCurrentWorkAdmission(f);
  const workspaceId = workspaceIdForOwner(f.turn.owner);
  const actor = f.environmentPackage.scope.triggerActor;
  const timestamp = f.environmentPackage.createdAt;
  const peerThread = await f.store.createThread(
    workspaceId,
    'same-sandbox-peer',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
    }
  );
  const foreignThread = await f.store.createThread(
    workspaceId,
    'foreign-sandbox-peer',
    undefined,
    'conversation',
    {
      visibility: 'workspace',
    }
  );
  const peerTurn = await f.store.createTurn(workspaceId, peerThread.id, 'Peer turn', actor, null, {
    startedAt: timestamp,
    triggerSource: { kind: 'user-input', summary: 'Peer turn' },
  });
  await f.store.updateTurn(peerTurn.id, { agentId: f.environmentPackage.agent.agentId });
  for (let index = 0; index < 3; index += 1) {
    await f.store.createItem({
      id: testEntityId('it', `work_peer_msg_${index}`),
      owner: peerTurn.owner,
      threadId: peerTurn.threadId,
      turnId: peerTurn.id,
      status: 'completed',
      createdAt: `2026-10-05T00:00:0${index}.000Z`,
      completedAt: timestamp,
      type: 'assistant-message',
      text: `Peer message ${index}`,
    });
  }
  await f.store.createItem({
    id: testEntityId('it', 'work_peer_reasoning'),
    owner: peerTurn.owner,
    threadId: peerTurn.threadId,
    turnId: peerTurn.id,
    status: 'completed',
    createdAt: timestamp,
    completedAt: timestamp,
    type: 'reasoning',
    summary: [],
    content: ['work-peer-reasoning-canary'],
  });
  const foreignTurn = await f.store.createTurn(
    workspaceId,
    foreignThread.id,
    'Foreign turn',
    actor,
    null,
    {
      startedAt: timestamp,
    }
  );

  const targetId = 'target_work_peers';
  const sameSandboxId = testEntityId('sbxi', 'work_peers_same');
  const foreignSandboxId = testEntityId('sbxi', 'work_peers_foreign');
  const peerLaunchId = testEntityId('launch', 'work_peers_same_launch');
  const foreignLaunchId = testEntityId('launch', 'work_peers_foreign_launch');
  const callerHandle = {
    bindingCompatibilityKey: 'c'.repeat(64),
    launchId: f.environmentPackage.scope.launchId,
    harnessHandleId: 'handle_work_peers_caller',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness_work_peers_same',
    workspaceId,
    threadId: f.turn.threadId,
    timestamp,
  };
  const peerHandle = {
    bindingCompatibilityKey: 'c'.repeat(64),
    launchId: peerLaunchId,
    harnessHandleId: 'handle_work_peers_same',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness_work_peers_same',
    workspaceId,
    threadId: peerThread.id,
    timestamp,
  };
  const foreignHandle = {
    bindingCompatibilityKey: 'c'.repeat(64),
    launchId: foreignLaunchId,
    harnessHandleId: 'handle_work_peers_foreign',
    effectiveSetupGeneration: 1,
    harnessInstanceId: 'harness_work_peers_foreign',
    workspaceId,
    threadId: foreignThread.id,
    timestamp,
  };
  await shutdownControlStoreWorkerClient();
  const fixtureWrite = sandboxFixture(f.coreDb);
  const allocatedTarget = fixtureWrite('allocateTarget', {
    deploymentId: 'dep_work_peers',
    identityId: 'id_work_peers',
    targetId,
    observedAt: timestamp,
  });
  fixtureWrite('publishTarget', {
    ...allocatedTarget,
    slotCount: 2,
    freshEmpty: true,
    physicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
    receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
    predecessorFenced: true,
    ready: true,
  });
  fixtureWrite('register', {
    runtimes: [
      {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness_binding_work_peers_same',
        harnessCompatibilityKey: 'b'.repeat(64),
        harnessInstanceId: 'harness_work_peers_same',
        imageDigest: `sha256:${'a'.repeat(64)}`,
        maxActiveTurns: 4,
        originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        sandboxBindingRef: 'sandbox_binding_work_peers_same',
        sandboxCompatibilityKey: 'a'.repeat(64),
        sandboxIntegrationBindingRef: 'integration_work_peers_same',
        sandboxRuntimeId: sameSandboxId,
        runtimeTargetId: targetId,
        timestamp,
      },
      {
        adapterId: 'codex',
        adapterVersion: '0.153.4',
        harnessBindingRef: 'harness_binding_work_peers_foreign',
        harnessCompatibilityKey: 'd'.repeat(64),
        harnessInstanceId: 'harness_work_peers_foreign',
        imageDigest: `sha256:${'b'.repeat(64)}`,
        originPhysicalEpoch: TEST_NANOHOST_PHYSICAL_EPOCH,
        sandboxBindingRef: 'sandbox_binding_work_peers_foreign',
        sandboxCompatibilityKey: 'e'.repeat(64),
        sandboxIntegrationBindingRef: 'integration_work_peers_foreign',
        sandboxRuntimeId: foreignSandboxId,
        runtimeTargetId: targetId,
        timestamp,
      },
    ],
    handles: [callerHandle, peerHandle, foreignHandle],
  });
  fixtureWrite('claimRun', {
    claim: testHarnessJoin({
      ...callerHandle,
      turnId: f.turn.id,
      sandboxRuntimeId: sameSandboxId,
      attemptId: callerAttemptId,
      agentId: f.environmentPackage.agent.agentId,
      harnessSequence: 1,
      originalLaunchRef: callerHandle.launchId,
    }),
    run: {
      incarnationId: sameSandboxId,
      timestamp,
      originalKey: `run-start:${callerAttemptId}`,
      harnessId: callerHandle.harnessInstanceId,
      handleId: callerHandle.harnessHandleId,
      sequence: 1,
      result: { operation: 'turn.start', turnId: f.turn.id, attemptId: callerAttemptId },
    },
  });
  fixtureWrite('peers', [
    testHarnessJoin({
      ...peerHandle,
      turnId: peerTurn.id,
      sandboxRuntimeId: sameSandboxId,
      attemptId: testEntityId('attempt', peerLaunchId),
      agentId: f.environmentPackage.agent.agentId,
      harnessSequence: 1,
      originalLaunchRef: peerLaunchId,
    }),
    testHarnessJoin({
      ...foreignHandle,
      turnId: foreignTurn.id,
      sandboxRuntimeId: foreignSandboxId,
      attemptId: testEntityId('attempt', foreignLaunchId),
      agentId: f.environmentPackage.agent.agentId,
      harnessSequence: 1,
      originalLaunchRef: foreignLaunchId,
    }),
  ]);
  await openAdmittedTestNanoHost(f.coreDb);

  const before = {
    peerTurns: f.store.listThreadTurns(workspaceId, peerThread.id),
    peerItems: f.store.listThreadItems(workspaceId, peerThread.id),
    foreignTurns: f.store.listThreadTurns(workspaceId, foreignThread.id),
  };
  const listed = await dispatchOpenkitWorkTool(f.input, 'work_peer_list', {
    future: 'additive-canary',
  });
  expect(listed.isError).toBe(false);
  const peers = listed.structuredContent!.peers as Array<Record<string, unknown>>;
  expect(peers).toHaveLength(1);
  expect(peers[0]).toMatchObject({
    agentId: f.environmentPackage.agent.agentId,
    runtime: 'codex',
    title: 'same-sandbox-peer',
    activeTurn: true,
  });
  expect(JSON.stringify(listed)).not.toMatch(
    /handle_work_peers_|work_peers_same_launch|additive-canary|foreign-sandbox-peer/
  );

  const page1 = await dispatchOpenkitWorkTool(f.input, 'work_peer_read', {
    handle: peers[0]!.handle,
    limit: 2,
  });
  expect(page1.structuredContent).toMatchObject({
    turns: [{ id: peerTurn.id, status: 'running', triggerSource: { kind: 'user-input' } }],
    items: [
      { id: testEntityId('it', 'work_peer_msg_2') },
      { id: testEntityId('it', 'work_peer_msg_1') },
    ],
    nextCursor: '2',
  });
  const page2 = await dispatchOpenkitWorkTool(f.input, 'work_peer_read', {
    handle: peers[0]!.handle,
    cursor: '2',
    limit: 10,
  });
  expect(page2.structuredContent).toMatchObject({
    items: [{ id: testEntityId('it', 'work_peer_msg_0') }],
    nextCursor: null,
  });
  expect(JSON.stringify([page1, page2])).not.toContain('work-peer-reasoning-canary');
  await expect(
    dispatchOpenkitWorkTool(f.input, 'work_peer_read', { handle: foreignLaunchId })
  ).rejects.toMatchObject({ code: 'peer_not_found' });
  expect({
    peerTurns: f.store.listThreadTurns(workspaceId, peerThread.id),
    peerItems: f.store.listThreadItems(workspaceId, peerThread.id),
    foreignTurns: f.store.listThreadTurns(workspaceId, foreignThread.id),
  }).toEqual(before);
});

// Drain and stop the native fixture owner before the next test can remove or reuse its roots.
afterEach(async () => {
  await shutdownControlStoreWorkerClient();
});
