import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkspaceResourceCatalog } from '../catalog/resource-catalog.js';
import {
  compactWorkspaceEvidenceBundles,
  listStoredWorkspaceEvidenceBundles,
  listWorkspaceEvidenceBundles,
  readWorkObservationBody,
  stageWorkObservationChunk,
} from '../evidence-bundles.js';
import { FsStore } from '../lib/store.js';
import { digestLlmSystemPrompt } from '../llm/system-prompt-digest.js';
import { recordAgentEnvironmentPackageSnapshot } from '../runtime/aep-snapshot-ledger.js';
import { prepareWorkerTurnJournalIntents } from '../runtime/worker-governance-turn-executor.js';
import { terminalizeGovernedWorkerTurn } from '../runtime/worker-turn-failure.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { createTestAgentSetup } from '../test-support/agent-environment.js';
import { createApp } from '../test-support/app.js';
import { createDemoWorkspaceForUser } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { notebookImportFixture } from '../test-support/notebook-import.js';
import { resolveAgentEnvironmentPackage } from '../test-support/prepared-agent-environment.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createEncryptedFileVaultBackend } from '../vault/vault-encrypted-file-backend.js';
import { FileStorageAdmission } from './artifacts/file-admission.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { openCoreDb, openWorkspaceDb } from './db.js';
import { applyMigrations, applyScopedMigrations } from './migrate.js';
import { projectTurnStatus, TurnStateSchema } from './retained-work-metadata-v1.js';
import { WORK_OBSERVATION_TRUNCATION_FEATURE } from './work-observation-collection.js';
import { appendRecoveredTurnObservation } from './work-observation-recovery.js';
import { appendWorkObservation, readWorkObservations } from './work-observations.js';
import { verifyWorkspaceExportTree, WORKSPACE_EXPORT_MANIFEST_FILE } from './workspace-export.js';
import { createVerifiedWorkspaceExport } from './workspace-transfer-routes.js';

/** Opens the real Workspace evidence owner used by both production portability directions. */
function workspaceDb(dataRoot: string, workspaceId: string) {
  const db = openWorkspaceDb(dataRoot, workspaceId);
  applyScopedMigrations(db);
  return db;
}

/** Re-seals an altered fixture member so the offline check reaches semantic validation. */
function replaceArchiveFixtureMember(
  exportRoot: string,
  manifestText: string,
  path: string,
  text: string
): void {
  const digest = (value: string) => `sha256:${createHash('sha256').update(value).digest('hex')}`;
  writeFileSync(join(exportRoot, path), text);
  const manifest = JSON.parse(manifestText) as {
    contentDigest: string;
    contentInventory: Array<{ path: string; bytes: number; digest: string }>;
  };
  const entry = manifest.contentInventory.find((row) => row.path === path)!;
  entry.bytes = Buffer.byteLength(text);
  entry.digest = digest(text);
  manifest.contentDigest = digest(JSON.stringify(manifest.contentInventory));
  writeFileSync(
    join(exportRoot, WORKSPACE_EXPORT_MANIFEST_FILE),
    `${JSON.stringify(manifest, null, 2)}\n`
  );
}

describe('work observation portable closure', () => {
  it.each([false, true])(
    'recovers implicit callRef and explicit runtime corr before archive download (truncated=%s)',
    async (truncated) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-portable-runtime-joins-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const workspace = await store.createWorkspace('Runtime joins');
      const thread = await store.createThread(workspace.id, 'Runtime joins');
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: workspace.id,
      });
      const agentSetup = createTestAgentSetup();
      const turn = await store.createTurn(
        workspace.id,
        thread.id,
        'Portable runtime recovery',
        { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        null,
        {
          status: 'running',
          executorKind: 'worker',
          agentId: agentSetup.manifest.id,
          captureCoverage: { scope: 'workspace', value: 'off' },
        }
      );
      const db = workspaceDb(dataRoot, workspace.id);
      const owner = { threadId: thread.id, turnId: turn.id };
      try {
        const environmentPackage = await resolveAgentEnvironmentPackage({
          captureCoverage: { scope: 'workspace', value: 'off' },
          agentSetup,
          launchId: 'launch_00000000-0000-73ad-ab4c-ebd551f7a576',
          triggerActor: turn.triggerActor,
          backend: { kind: 'openshell' },
          requestId: 'portable-runtime',
          turn,
          turnInput: 'Portable runtime recovery',
          workspaceCwd: '/workspace',
          workspaceRoots: [],
        });
        await recordAgentEnvironmentPackageSnapshot(db, {
          createdAt: environmentPackage.createdAt,
          environmentPackage,
        });
        // A packaged self-check has an original materialization journal and no Task context slot.
        const entry = createSchedulerAdmissionEntry(coreDb, {
          ...owner,
          workspaceId: workspace.id,
          requestId: 'portable-runtime',
          queueEntryId: `queue_${turn.id}`,
          backendId: 'nanohost',
          triggerActor: turn.triggerActor,
          requestedAgentId: agentSetup.manifest.id,
          profileRef: null,
          inputRef: schedulerFixtureInput(workspace.id, turn.id, 'Portable runtime recovery'),
        });
        const attempt = recordTestExecutionAttempt(coreDb, {
          entry,
          attemptId: testEntityId('attempt', turn.id),
          launchId: environmentPackage.scope.launchId,
          inputRef: environmentPackage.snapshotId,
          bindingRef: `binding:${turn.id}`,
          sessionCompatibilityKey: 'fixture',
          now: () => turn.startedAt!,
        });
        await store.updateTurn(
          turn.id,
          { agentId: agentSetup.manifest.id },
          {
            journalIntents: await prepareWorkerTurnJournalIntents(
              db,
              environmentPackage,
              attempt,
              null
            ),
          }
        );
        expect(store.getTurnLineage(turn)?.launchId).toBe(environmentPackage.scope.launchId);
        for (const [index, corr] of [undefined, 'explicit-runtime-group'].entries()) {
          await appendWorkObservation(db, {
            ...owner,
            bodies: [],
            observation: {
              id: `runtime_${index}`,
              type: 'runtime.observed',
              obs: 'worker-shim',
              ts: turn.startedAt!,
              ...(corr === undefined ? {} : { corr }),
              payload: {
                observationId: `runtime_${index}`,
                sourceRef: `source_${index}`,
                sourceSequence: index + 1,
                observedAt: turn.startedAt!,
                fact: {
                  kind: 'tool',
                  runtimeOriginRef: null,
                  callRef: index === 0 ? 'runtime-call-source' : 'runtime-explicit-call-source',
                  phase: 'started',
                  toolName: 'example.read',
                },
                content: { state: 'off' },
              },
            },
          });
        }
        const exportSnapshot = (
          id: string,
          repositoryWorkspaceDb = (workspace: string) => workspaceDb(dataRoot, workspace)
        ) =>
          createVerifiedWorkspaceExport({
            fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
            requestActor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
            authorityUserId: 'usr_00000000-0000-7000-8000-000000000001',
            coreDb,
            dataRoot,
            exportId: testEntityId('wsexp', id),
            repositoryWorkspaceDb,
            store,
            workspaceId: workspace.id,
          });
        const readTurnHead = () =>
          db.sqlite
            .prepare('SELECT record_json AS json, status FROM control_turns WHERE id=?')
            .get(turn.id) as { json: string; status: string };
        let liveHead: ReturnType<typeof readTurnHead> | undefined;
        if (truncated) {
          await expect(
            appendWorkObservation(db, {
              ...owner,
              bodies: [],
              observation: {
                id: 'runtime_overflow',
                type: 'runtime.observed',
                obs: 'worker-shim',
                corr: 'x'.repeat(61_440),
                ts: turn.startedAt!,
                payload: {
                  observationId: 'runtime_overflow',
                  sourceRef: 'source_0',
                  sourceSequence: 3,
                  observedAt: turn.startedAt!,
                  fact: {
                    kind: 'tool',
                    runtimeOriginRef: null,
                    callRef: 'overflow',
                    phase: 'started',
                  },
                  content: { state: 'off' },
                },
              },
            })
          ).rejects.toMatchObject({ disposition: 'truncated' });
          liveHead = readTurnHead();
          const live = await exportSnapshot('export_runtime_joins_live');
          expect(live.verified.manifest.requiredFeatures).toContain(
            WORK_OBSERVATION_TRUNCATION_FEATURE
          );
          const turnBytes = live.verified.fileContents.get('records/turns.jsonl')!;
          const header = JSON.parse(turnBytes.trim());
          expect(header.observationTruncation).toEqual({
            reason: 'unresolved-call-bytes',
            omittedCount: 1,
            firstOmittedSequence: 3,
            lastOmittedSequence: 3,
            tail: 'unknown',
          });
          expect(['pending', 'running']).toContain(header.status);
          expect(header).not.toHaveProperty('observationCutoff');
          expect(header).not.toHaveProperty('observationCounter');
          const path = `workspace-files/threads/${thread.id}/turns/${turn.id}/observations.jsonl`;
          const rows = live.verified.fileContents.get(path)!.trimEnd().split('\n');
          expect(rows.map((row) => JSON.parse(row).type)).toEqual([
            'runtime.observed',
            'runtime.observed',
          ]);
        }
        const terminal = await terminalizeGovernedWorkerTurn({
          launchId: environmentPackage.scope.launchId,
          completedAt: turn.startedAt!,
          errorCode: 'worker_governance_restart_recovery',
          message: 'Worker execution was interrupted during NanoCore restart recovery.',
          outcome: 'interrupted',
          requestId: null,
          store,
          turnId: turn.id,
        });
        const reap = await appendRecoveredTurnObservation(db, terminal, 'anchored-cleanup')!;
        const sourceRows = readWorkObservations(db, owner);
        expect(sourceRows[0]).not.toHaveProperty('corr');
        expect(reap.payload.unresolvedCalls).toEqual([
          {
            corr: 'runtime-call-source',
            type: 'runtime.observed',
            name: 'example.read',
            ts: turn.startedAt,
          },
          {
            corr: 'explicit-runtime-group',
            type: 'runtime.observed',
            name: 'example.read',
            ts: turn.startedAt,
          },
        ]);
        const exported = await exportSnapshot('export_runtime_joins');
        expect(
          exported.verified.manifest.requiredFeatures.includes(WORK_OBSERVATION_TRUNCATION_FEATURE)
        ).toBe(truncated);
        if (truncated) {
          expect(reap.payload.truncation).toEqual({
            reason: 'unresolved-call-bytes',
            omittedCount: 1,
            firstOmittedSequence: 3,
            lastOmittedSequence: 3,
            tail: 'unknown',
          });
          const path = `workspace-files/threads/${thread.id}/turns/${turn.id}/observations.jsonl`;
          const rows = exported.verified.fileContents.get(path)!.trimEnd().split('\n');
          expect(JSON.parse(rows.at(-1)!).payload.truncation).toEqual(reap.payload.truncation);
        }
        const app = createApp({ coreDb, dataRoot, store });
        const archive = await app.request(
          `/api/app/workspaces/${workspace.id}/exports/${exported.verified.manifest.id}/archive`
        );
        expect(archive.status).toBe(200);
        if (liveHead) {
          await shutdownControlStoreWorkerClient();
          const terminalHead = readTurnHead();
          const setTurnHead = (head: ReturnType<typeof readTurnHead>) =>
            db.sqlite
              .prepare('UPDATE control_turns SET record_json=?, status=? WHERE id=?')
              .run(head.json, head.status, turn.id);
          setTurnHead(liveHead);
          try {
            expect
              .soft(() => readWorkObservations(db, owner))
              .toThrow(/live Turn cannot carry a terminal observation reap/);
            await expect(
              exportSnapshot('export_runtime_joins_race', (id) => {
                setTurnHead(terminalHead);
                return workspaceDb(dataRoot, id);
              })
            ).rejects.toThrow(/Turn changed while selecting its observation snapshot/);
          } finally {
            setTurnHead(terminalHead);
          }

          const exportRoot = join(
            dataRoot,
            'server',
            'exports',
            'workspaces',
            workspace.id,
            exported.verified.manifest.id
          );
          const path = 'records/turns.jsonl';
          const header = JSON.parse(exported.verified.fileContents.get(path)!.trim());
          replaceArchiveFixtureMember(
            exportRoot,
            exported.verified.manifestText,
            path,
            `${JSON.stringify({ ...header, status: projectTurnStatus(TurnStateSchema.parse(liveHead.status)), completedAt: null })}\n`
          );
          expect
            .soft(() => verifyWorkspaceExportTree({ exportRoot }))
            .toThrow(/live Turn cannot carry a terminal observation reap/);
        }
      } finally {
        db.sqlite.close();
        coreDb.sqlite.close();
      }
    }
  );

  it.each([null, 'ws_00000000-0000-7f9c-aa14-53566c621405'])(
    'validates env.bound source owner (%s)',
    async (foreignOwner) => {
      const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-portable-environment-'));
      const coreDb = openCoreDb(dataRoot);
      applyMigrations(coreDb);
      ensureLocalUser(coreDb);
      const store = new FsStore({ dataRoot });
      const demo = createDemoWorkspaceForUser('usr_00000000-0000-7000-8000-000000000001');
      await store.importWorkspaceSnapshot({
        ...notebookImportFixture({ workspaceId: demo.workspace.id, knowledge: [] }),
        workspace: demo.workspace,
        threads: [demo.thread],
        turns: [],
        knowledge: [],
        itemRevisions: [],
        artifacts: [],
        turnEvents: [],
      });
      recordWorkspaceOwnerMembership({
        coreDb,
        ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
        workspaceId: demo.workspace.id,
      });
      const turn = await store.createTurn(
        demo.workspace.id,
        demo.thread.id,
        'Portable environment',
        { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
        null,
        { captureCoverage: { scope: 'workspace', value: 'off' } }
      );
      const db = workspaceDb(dataRoot, demo.workspace.id);
      const environment = {
        version: '0.0.0',
        workspaceId: demo.workspace.id,
        assistantSkillAdmission: {
          catalogRevision: 17,
          skills: [
            {
              skillId: 'historical-source-skill',
              versionId: `sha256:${'c'.repeat(64)}`,
              contentDigest: `sha256:${'c'.repeat(64)}`,
            },
          ],
        },
        systemPromptDigest: digestLlmSystemPrompt({
          endpoint: 'responses',
          request: { instructions: 'Portable system prompt' },
        }),
        tools: [
          { name: 'example.read', inputSchemaDigest: 'a'.repeat(64) },
          { name: 'example.write', inputSchemaDigest: 'b'.repeat(64) },
        ],
      };
      const recovery = {
        reason: 'restart',
        lastObservedTs: turn.startedAt,
        unresolvedCalls: [{ corr: 'call_1', type: 'model', name: null, ts: turn.startedAt! }],
        inferredBy: 'core-recovery',
      };
      try {
        await appendWorkObservation(db, {
          threadId: demo.thread.id,
          turnId: turn.id,
          observation: {
            id: `env:${turn.id}`,
            type: 'env.bound',
            ts: turn.startedAt!,
            obs: 'nanocore',
            ret: 'turn-evidence',
            payload: { ...environment, workspaceId: demo.workspace.id },
          },
          bodies: [],
        });
        // Publish the actual Core-local terminal before selecting its retained archive fixture.
        await store.completeTurn(turn.id, { status: 'interrupted', completedAt: turn.startedAt! });
        const reapRow = db.sqlite
          .prepare(
            "SELECT record_json FROM control_work_observations WHERE turn_id=? AND json_extract(record_json,'$.type')='turn.reap'"
          )
          .get(turn.id) as { record_json: string };
        const retainedReap = JSON.parse(reapRow.record_json);
        // This test supplies historical recovery bytes; the live native terminal guard remains unchanged.
        db.sqlite
          .prepare(
            "UPDATE control_work_observations SET record_json=? WHERE turn_id=? AND json_extract(record_json,'$.type')='turn.reap'"
          )
          .run(
            JSON.stringify({
              ...retainedReap,
              corr: 'recovery-group',
              parent: `env:${turn.id}`,
              payload: recovery,
            }),
            turn.id
          );
        const exported = await createVerifiedWorkspaceExport({
          fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
          requestActor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
          authorityUserId: 'usr_00000000-0000-7000-8000-000000000001',
          coreDb,
          dataRoot,
          exportId: testEntityId('wsexp', 'export_environment'),
          repositoryWorkspaceDb: (id) => workspaceDb(dataRoot, id),
          store,
          workspaceId: demo.workspace.id,
        });
        expect(loadWorkspaceResourceCatalog(dataRoot, demo.workspace.id).skills.entries).toEqual(
          []
        );
        const observationFile = [...exported.verified.fileContents.keys()].find((path) =>
          path.endsWith('/observations.jsonl')
        )!;
        if (foreignOwner !== null) {
          // Corrupt the private portable input after a valid export, leaving the live source intact.
          const exportRoot = join(
            dataRoot,
            'server',
            'exports',
            'workspaces',
            demo.workspace.id,
            exported.verified.manifest.id
          );
          const lines = exported.verified.fileContents.get(observationFile)!.split('\n');
          const retained = JSON.parse(lines[0]!);
          expect(retained.type).toBe('env.bound');
          retained.payload.workspaceId = foreignOwner;
          lines[0] = JSON.stringify(retained);
          const text = lines.join('\n');
          replaceArchiveFixtureMember(
            exportRoot,
            exported.verified.manifestText,
            observationFile,
            text
          );
          exported.verified = verifyWorkspaceExportTree({ exportRoot });
          expect(
            JSON.parse(exported.verified.fileContents.get(observationFile)!.split('\n')[0]!).payload
              .workspaceId
          ).toBe(foreignOwner);
        }
        expect(
          JSON.parse(exported.verified.fileContents.get(observationFile)!.split('\n')[0]!).payload
            .assistantSkillAdmission
        ).toEqual(environment.assistantSkillAdmission);
        const app = createApp({ coreDb, dataRoot, store });
        const archive = await app.request(
          `/api/app/workspaces/${demo.workspace.id}/exports/${exported.verified.manifest.id}/archive`
        );
        expect(archive.status).toBe(200);
        const bytes = await archive.arrayBuffer();
        expect(Array.from(new Uint8Array(bytes).subarray(0, 4))).toEqual([0x28, 0xb5, 0x2f, 0xfd]);
        expect(
          readWorkObservations(db, { threadId: demo.thread.id, turnId: turn.id })[0]?.payload
        ).toEqual(environment);
      } finally {
        db.sqlite.close();
        coreDb.sqlite.close();
      }
    }
  );

  it('exports retained restricted originals through publication, hold, and expiry', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-portable-observations-'));
    const coreDb = openCoreDb(dataRoot);
    applyMigrations(coreDb);
    ensureLocalUser(coreDb);
    const store = new FsStore({ dataRoot });
    const demo = createDemoWorkspaceForUser('usr_00000000-0000-7000-8000-000000000001');
    await store.importWorkspaceSnapshot({
      ...notebookImportFixture({ workspaceId: demo.workspace.id, knowledge: [] }),
      workspace: demo.workspace,
      threads: [demo.thread],
      turns: [],
      knowledge: [],
      itemRevisions: [],
      artifacts: [],
      turnEvents: [],
    });
    recordWorkspaceOwnerMembership({
      coreDb,
      ownerUserId: 'usr_00000000-0000-7000-8000-000000000001',
      workspaceId: demo.workspace.id,
    });
    const turn = await store.createTurn(
      demo.workspace.id,
      demo.thread.id,
      'Observe work',
      { kind: 'user', id: 'usr_00000000-0000-7000-8000-000000000001' },
      null,
      { captureCoverage: { scope: 'workspace', value: 'on' } }
    );
    const db = workspaceDb(dataRoot, demo.workspace.id);
    const bytes = Buffer.from('  exact original é\n\tfinal  ');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    createEncryptedFileVaultBackend({
      masterKey: Buffer.alloc(32, 17),
      storeDir: join(dataRoot, 'server', 'vault'),
    }).store({
      material: 'system_secret_export_canary',
      metadata: { ownerScope: 'server' },
      referenceId: 'vault_00000000-0000-701e-8fe9-0839eee2173c',
    });
    const systemSecretFile = readFileSync(
      join(
        dataRoot,
        'server',
        'vault',
        'entries',
        'vault_00000000-0000-701e-8fe9-0839eee2173c',
        '1.enc'
      )
    );
    try {
      await appendWorkObservation(db, {
        threadId: demo.thread.id,
        turnId: turn.id,
        observation: {
          id: 'model_response',
          type: 'model.observed',
          ts: '2026-09-22T00:00:00.000Z',
          obs: 'llm-gateway',
          corr: 'call_1',
          payload: {
            attempt: 0,
            direction: 'response',
            event: 'text_end',
            runtimeOriginRef: null,
            content: { state: 'expected' },
          },
        },
        bodies: [{ id: 'body_1', bytes, mediaType: 'text/plain', boundary: 'assistant.text' }],
      });
      const sourceBundle = listStoredWorkspaceEvidenceBundles(db, demo.workspace.id)[0]!;
      expect(listWorkspaceEvidenceBundles(db, demo.workspace.id)).toEqual([]);
      expect(
        readWorkObservationBody(db, {
          bundleId: sourceBundle.id,
          threadId: demo.thread.id,
          turnId: turn.id,
          createdAt: sourceBundle.createdAt,
          sha256,
        })
      ).toEqual(bytes);
      await stageWorkObservationChunk(db, {
        bundleId: 'evb_unpublished',
        threadId: demo.thread.id,
        turnId: turn.id,
        createdAt: '2026-09-22T00:00:01.000Z',
        sha256: createHash('sha256').update('xy').digest('hex'),
        totalBytes: 2,
        chunkCount: 2,
        chunkIndex: 0,
        byteOffset: 0,
        bytes: Buffer.from('x'),
      });
      const exported = await createVerifiedWorkspaceExport({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        requestActor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
        authorityUserId: 'usr_00000000-0000-7000-8000-000000000001',
        coreDb,
        dataRoot,
        exportId: testEntityId('wsexp', 'export_observations'),
        repositoryWorkspaceDb: (id) => workspaceDb(dataRoot, id),
        store,
        workspaceId: demo.workspace.id,
      });
      const verified = exported.verified;
      expect(
        verified.manifest.contentInventory.some((entry) =>
          readFileSync(
            join(
              dataRoot,
              'server',
              'exports',
              'workspaces',
              demo.workspace.id,
              verified.manifest.id,
              entry.path
            )
          ).equals(systemSecretFile)
        )
      ).toBe(false);
      expect(
        verified.manifest.contentInventory.some((entry) =>
          readFileSync(
            join(
              dataRoot,
              'server',
              'exports',
              'workspaces',
              demo.workspace.id,
              verified.manifest.id,
              entry.path
            )
          ).equals(bytes)
        )
      ).toBe(true);
      expect(
        [...verified.binaryFileContents.values()].some((value) => Buffer.from(value).equals(bytes))
      ).toBe(true);
      expect(verified.fileContents.get('records/evidence-bundles.jsonl')).not.toContain(
        'evb_unpublished'
      );
      db.sqlite
        .prepare(
          "UPDATE evidence_bundles SET retention_class = 'legal-hold' WHERE evidence_bundle_id = ?"
        )
        .run(sourceBundle.id);
      const heldExport = await createVerifiedWorkspaceExport({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        requestActor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
        authorityUserId: 'usr_00000000-0000-7000-8000-000000000001',
        coreDb,
        dataRoot,
        exportId: testEntityId('wsexp', 'export_held_observations'),
        repositoryWorkspaceDb: (id) => workspaceDb(dataRoot, id),
        store,
        workspaceId: demo.workspace.id,
      });
      expect(
        [...heldExport.verified.binaryFileContents.values()].some((value) =>
          Buffer.from(value).equals(bytes)
        )
      ).toBe(true);
      expect(heldExport.verified.fileContents.get('records/evidence-bundles.jsonl')).toContain(
        'legal-hold'
      );
      db.sqlite
        .prepare(
          "UPDATE evidence_bundles SET retention_class = 'restricted-raw' WHERE evidence_bundle_id = ?"
        )
        .run(sourceBundle.id);
      expect(
        compactWorkspaceEvidenceBundles({
          workspaceDb: db,
          workspaceId: demo.workspace.id,
          olderThan: '2026-09-23T00:00:00.000Z',
        }).expiredCount
      ).toBe(2);
      const expiredExport = await createVerifiedWorkspaceExport({
        fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
        requestActor: { kind: 'local', userId: 'usr_00000000-0000-7000-8000-000000000001' },
        authorityUserId: 'usr_00000000-0000-7000-8000-000000000001',
        coreDb,
        dataRoot,
        exportId: testEntityId('wsexp', 'export_expired_observations'),
        repositoryWorkspaceDb: (id) => workspaceDb(dataRoot, id),
        store,
        workspaceId: demo.workspace.id,
      });
      expect(
        expiredExport.verified.manifest.contentInventory.some((entry) =>
          readFileSync(
            join(
              dataRoot,
              'server',
              'exports',
              'workspaces',
              demo.workspace.id,
              expiredExport.verified.manifest.id,
              entry.path
            )
          ).equals(bytes)
        )
      ).toBe(false);
    } finally {
      db.sqlite.close();
      coreDb.sqlite.close();
    }
  });
});
