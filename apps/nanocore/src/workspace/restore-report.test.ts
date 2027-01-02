// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import {
  OPERATION_DEFINITIONS,
  type WorkspaceRestorePreview,
  type WorkspaceRestoreResult,
} from '@openkit/app-api-schemas';
import { allocateEntityId } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyAccessTokenLifecycleOffMain } from '../auth/identity-storage.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import { FileStorageAdmission } from '../files/file-admission.js';
import { OperationError } from '../operation-error.js';
import { createOperationEngine } from '../operation-invocation.js';
import {
  getCoreStorageClient,
  shutdownAllCoreStorageClients,
} from '../storage/core-write-entry.js';
import { shutdownFileWorker } from '../storage/file-worker-client.js';
import {
  workspaceGenerationPath,
  workspaceLiveDir,
  workspaceRestoreCandidateDir,
  workspaceRestorePredecessorDir,
} from '../storage/fs-layout.js';
import { CORE_CALLER } from '../storage/storage-caller.js';
import { coreTarget } from '../storage/workspace-target.js';
import {
  workspaceRestoreCommand,
  workspaceRestoreServerPolicyNarrowingDigest,
  workspaceRestoreW7OriginalKey,
  workspaceStorageOperations,
} from '../storage-operations/workspace.js';
import { runCliOp } from '../test-support/administrator-cli.js';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  joinWorkspace,
  ok,
  openSession,
  type Reply,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { restrictThread } from '../test-support/governed-change.js';
import { openRuntimeConfig } from '../test-support/runtime-config.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';
import { page } from '../test-support/workspace-content.js';
import { createWorkspaceOperations } from './workspace-operations.js';
import * as evidence from './workspace-restore-evidence.js';
import { admittedServerPolicyWithHead } from './workspace-restore-steps.js';
import { captureWorkspaceBackupOffMain } from './workspace-snapshot-service.js';

const BUSY = ['workspace_frozen', 'capacity-exceeded'];

async function call(
  core: Core,
  operation: string,
  input: Readonly<Record<string, unknown>>,
  caller?: Caller,
  requestId = input.requestId as string | undefined
): Promise<Reply> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const reply = await core.call(operation, input, caller, requestId);
    if (!BUSY.includes(reply.body?.code) || Date.now() > deadline) return reply;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function administratorOperations(
  dataRoot: string,
  userId: string,
  tokenId: string,
  recheckEntry?: () => Promise<void>
) {
  const runtimeConfig = await openRuntimeConfig({ dataRoot });
  const invoke = createOperationEngine(
    createWorkspaceOperations({
      dataRoot,
      runtimeConfig,
      fileAdmission: new FileStorageAdmission(dataRoot, () => 0n),
      releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
    }),
    { dataRoot, runtimeConfig, readers: {} }
  );
  const entry = {
    kind: 'public',
    actor: { kind: 'token', userId, tokenId, tokenScope: 'server-admin' },
    ...(recheckEntry && { recheckEntry }),
  } as const;
  return { invoke, entry, runtimeConfig };
}

let seededTeam: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  seededTeam = await seedTeam();
});

afterAll(disposeCores);

/** Commits a real stopped W7 restore attempt through the Workspace storage owner. */
async function commitStoppedLegacyRestore(input: {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly administratorUserId: string;
  readonly tokenId: string;
  readonly backupId: string;
  readonly sourceManifestDigest: string;
  readonly requestId: string;
  readonly expectedRegistryRevision: number;
}): Promise<number> {
  const policyAtStart = await admittedServerPolicyWithHead(input.dataRoot);
  if (!policyAtStart.headRevisionId) {
    throw new Error('Expected admitted Server Policy head revision id.');
  }
  const narrowingDigest = workspaceRestoreServerPolicyNarrowingDigest(
    { finite: [], writes: [] },
    { removed: [], blocked: [] }
  );
  const preservationBackupId = allocateEntityId('wsbak');
  const command = workspaceRestoreCommand({
    workspaceId: input.workspaceId,
    backupId: input.backupId,
    acknowledgeLostSafety: true,
  });
  const capturedPreservation = await captureWorkspaceBackupOffMain(input.dataRoot, {
    caller: CORE_CALLER,
    workspaceId: input.workspaceId,
    backupId: preservationBackupId,
    purpose: 'preservation',
    requestBinding: {
      command: 'workspace.backup-restore',
      requestId: input.requestId,
      actorId: input.administratorUserId,
      inputHash: sha256CanonicalJson(command),
    },
    signal: new AbortController().signal,
  });
  if (!capturedPreservation.capture) {
    throw new Error('Expected preservation backup capture before stopped legacy restore.');
  }
  const committed = await getCoreStorageClient(input.dataRoot).write(
    coreTarget(input.dataRoot),
    workspaceStorageOperations.ops.restoreStartCommit,
    {
      caller: { kind: 'user', userId: input.administratorUserId, isDeploymentAdministrator: true },
      actor: {
        kind: 'token',
        userId: input.administratorUserId,
        tokenId: input.tokenId,
        tokenScope: 'server-admin',
      },
      start: {
        workspaceId: input.workspaceId,
        backupId: input.backupId,
        acknowledgeLostSafety: true,
        dataRoot: input.dataRoot,
        expectedRegistryRevision: input.expectedRegistryRevision,
        requestId: input.requestId,
        sourceManifestDigest: input.sourceManifestDigest,
        preservationBackupId,
        preservationManifestDigest: capturedPreservation.capture.manifestDigest,
        expectedServerPolicyHeadRevisionId: policyAtStart.headRevisionId,
        serverPolicyNarrowingDigest: narrowingDigest,
      },
    }
  );
  return committed.value.registryRevision;
}

describe('Workspace restore through the App API and administrator command', () => {
  it('previews named losses including equal-length edits, refuses bare boolean and stale choice, restores via CLI, and matches App API and CLI results after source removal', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const { workspaceId, owner, member, administrator } = seededTeam;

    // Issue a server-admin bearer token for the administrator CLI.
    const { token: adminToken } = ok(
      await call(
        core,
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );

    // The same Thread has different names and different audiences in the two inventories.
    const savedThread = ok(
      await call(
        core,
        'thread.create',
        { workspaceId, name: 'Seed plan', visibility: 'workspace' },
        owner.session
      )
    );
    const list0 = ok(await call(core, 'knowledge.notebook.list', { workspaceId }, owner.session));
    const createdPage = ok(
      await call(
        core,
        'knowledge.notebook.create',
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: list0.notebookRevision,
          path: 'guide.md',
          content: page('Planting guide', 'Planting dose: 1000 ml', {
            kind: 'workspace',
            workspaceId,
          }),
          summary: 'Add guide',
        },
        owner.session
      )
    );

    const backupId = allocateEntityId('wsbak');
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );

    // Post-backup changes: equal-length edit on guide.md + new conversation.
    ok(
      await call(
        core,
        'knowledge.notebook.update',
        {
          workspaceId,
          requestId: randomUUID(),
          baseRevision: createdPage.notebookRevision,
          changes: [
            {
              path: 'guide.md',
              content: page('Planting guide', 'Planting dose: 9999 ml', {
                kind: 'workspace',
                workspaceId,
              }),
            },
          ],
          summary: 'Equal-length dose change',
        },
        owner.session
      )
    );
    ok(
      await call(
        core,
        'thread.create',
        { workspaceId, name: 'Later task', visibility: 'workspace' },
        owner.session
      )
    );

    ok(
      await call(
        core,
        'thread.update',
        { workspaceId, threadId: savedThread.id, name: 'Restricted seed plan' },
        owner.session
      )
    );
    await restrictThread(core, workspaceId, owner, { target: savedThread.id, readers: [member] });

    // A-POL-75: Workspace visibility does not override a managed Thread audience.
    const restricted = ok(
      await call(
        core,
        'thread.create',
        { workspaceId, name: 'Private planting record', visibility: 'workspace' },
        owner.session
      )
    );
    await restrictThread(core, workspaceId, owner, { target: restricted.id, readers: [member] });

    // Archive Workspace so restore preview is eligible.
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));

    // Non-administrators (ordinary owner and member) are refused without disclosure.
    for (const caller of [owner.session, member.session]) {
      const deniedList = await call(
        core,
        'workspace.backup-restore-preview',
        { workspaceId },
        caller
      );
      expect(deniedList.status).toBe(403);
      const deniedPreview = await call(
        core,
        'workspace.backup-restore-preview',
        { workspaceId, backupId },
        caller
      );
      expect(deniedPreview.status).toBe(403);
    }

    // List-only preview returns the verified candidate and selected: null.
    const listPreview = ok(
      await call(core, 'workspace.backup-restore-preview', { workspaceId }, administrator.session)
    );
    expect(listPreview.selected).toBeNull();
    expect(
      listPreview.candidates.restorable.map((c: { backupId: string }) => c.backupId)
    ).toContain(backupId);

    // Full preview via App API (Web seam) and via bundled CLI agree on every fact.
    const apiPreview = ok(
      await call(
        core,
        'workspace.backup-restore-preview',
        { workspaceId, backupId },
        administrator.session
      )
    );
    const cliPreviewRun = await runCliOp(core, adminToken, 'workspace.backup-restore-preview', {
      workspaceId,
      backupId,
    });
    expect(cliPreviewRun.exitCode).toBe(0);
    expect(cliPreviewRun.envelope.ok).toBe(true);
    const cliPreview = cliPreviewRun.envelope.data as typeof apiPreview;

    for (const preview of [apiPreview, cliPreview]) {
      expect(JSON.stringify(preview)).not.toContain(restricted.id);
      expect(JSON.stringify(preview)).not.toContain('Private planting record');
      expect(preview.selected.presentation.comesBack).toContain('Seed plan');
      expect(JSON.stringify(preview)).not.toContain('Restricted seed plan');
      expect(JSON.stringify(preview.selected.willBeLost)).not.toContain(savedThread.id);
    }
    expect(apiPreview.selected.canRestore).toBe(true);
    expect(apiPreview.selected.canonicalChoice).toEqual(cliPreview.selected.canonicalChoice);
    expect(apiPreview.selected.willBeLost).toEqual(cliPreview.selected.willBeLost);
    expect(apiPreview.selected.presentation.comesBack).toBe(
      cliPreview.selected.presentation.comesBack
    );
    expect(apiPreview.selected.presentation.willBeLost).toBe(
      cliPreview.selected.presentation.willBeLost
    );
    expect(apiPreview.selected.presentation.whoCanSeeIt).toBe(
      cliPreview.selected.presentation.whoCanSeeIt
    );
    expect(apiPreview.selected.presentation.kept).toBe(cliPreview.selected.presentation.kept);
    expect(apiPreview.selected.presentation.cancelButtonLabel).toBe('Cancel');

    // Equal-length edit on guide.md and later conversation are explicitly named.
    expect(
      apiPreview.selected.willBeLost.some(
        (item: { kind: string; change: string; itemId?: string }) =>
          item.kind === 'knowledge-page' &&
          item.change === 'equal-length-edit-lost' &&
          item.itemId === 'guide'
      )
    ).toBe(true);
    expect(
      apiPreview.selected.willBeLost.some(
        (item: { kind: string; label: string }) =>
          item.kind === 'conversation' && item.label.includes('Later task')
      )
    ).toBe(true);

    // Retired bare boolean acknowledgeLostSafety is rejected at the public seam.
    const retiredBare = await call(
      core,
      'workspace.backup-restore',
      {
        workspaceId,
        backupId,
        requestId: randomUUID(),
        acknowledgeLostSafety: true,
      },
      administrator.session
    );
    expect(retiredBare.status).toBe(400);

    // Stale choice refusal: edit after review, re-archive, submit old canonicalChoice -> 409.
    const staleChoice = apiPreview.selected.canonicalChoice;
    ok(await call(core, 'workspace.unarchive', { workspaceId }, owner.session));
    ok(
      await call(
        core,
        'thread.create',
        { workspaceId, name: 'Concurrent edit after preview', visibility: 'workspace' },
        owner.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));

    const staleReply = await call(
      core,
      'workspace.backup-restore',
      {
        workspaceId,
        backupId,
        requestId: randomUUID(),
        confirmedChoice: staleChoice,
      },
      administrator.session
    );
    expect(staleReply.status).toBe(409);
    expect(staleReply.body.details?.reason).toBe('restore_choice_changed');

    // Fresh preview -> confirm via bundled CLI.
    const freshPreview = ok(
      await call(
        core,
        'workspace.backup-restore-preview',
        { workspaceId, backupId },
        administrator.session
      )
    );
    expect(freshPreview.selected.canRestore).toBe(true);

    const restoreRequestId = randomUUID();
    const cliRestoreRun = await runCliOp(core, adminToken, 'workspace.backup-restore', {
      workspaceId,
      backupId,
      requestId: restoreRequestId,
      confirmedChoice: freshPreview.selected.canonicalChoice,
    });
    expect(cliRestoreRun.exitCode).toBe(0);
    expect(cliRestoreRun.envelope.ok).toBe(true);
    const cliRestore = cliRestoreRun.envelope.data as WorkspaceRestoreResult;

    expect(cliRestore.command).toBe('restore');
    expect(cliRestore.disposition).toBe('restored');
    expect(cliRestore.state).toBe('completed');
    expect(cliRestore.attempt.restoreOriginalKey).toContain(restoreRequestId);
    expect(cliRestore.attempt.w7Revision).toBeGreaterThan(0);
    expect(cliRestore.currentState.lifecycleState).toBe('active');
    expect(cliRestore.currentState.scopeAdmitted).toBe(true);
    expect(cliRestore.nextAction).not.toBe('none');
    expect(cliRestore.presentation.state).toContain('is ready.');
    expect(cliRestore.presentation.nextStep).toMatch(/^Administrator:/);

    // Inspect via App API and via CLI using exact (restoreOriginalKey, w7Revision) -> identical facts.
    const exactSelection = {
      kind: 'attempt' as const,
      restoreOriginalKey: cliRestore.attempt.restoreOriginalKey,
      w7Revision: cliRestore.attempt.w7Revision,
    };
    const apiInspect = ok(
      await call(
        core,
        'workspace.recovery-inspect',
        { workspaceId, selection: exactSelection },
        administrator.session
      )
    );
    const cliInspectRun = await runCliOp(core, adminToken, 'workspace.recovery-inspect', {
      workspaceId,
      selection: exactSelection,
    });
    expect(cliInspectRun.exitCode).toBe(0);
    const cliInspect = cliInspectRun.envelope.data as typeof apiInspect;

    expect(apiInspect.attempt).toEqual(cliInspect.attempt);
    expect(apiInspect.outcome).toEqual(cliInspect.outcome);
    expect(apiInspect.presentation).toEqual(cliInspect.presentation);
    expect(apiInspect.nextStep).toEqual(cliInspect.nextStep);
    expect(apiInspect.presentation).toEqual(cliRestore.presentation);
    expect(apiInspect.presentation.cameBack).toContain('Seed plan');
    expect(apiInspect.presentation.cameBack).toContain('guide page');
    expect(apiInspect.presentation.notRestored).toContain('Later task');
    expect(JSON.stringify(apiInspect)).not.toContain('Restricted seed plan');
    expect(JSON.stringify(apiInspect)).not.toContain('Private planting record');
    expect(JSON.stringify(apiInspect)).not.toContain(restricted.id);

    // Verify restored content: Seed plan is back, Later task is gone, and guide.md reverted its equal-length edit to 1000 ml.
    const threadsAfter = ok(await call(core, 'thread.list', { workspaceId }, owner.session));
    const threadNamesAfter = threadsAfter.items.map((t: { name: string }) => t.name);
    expect(threadNamesAfter).toContain('Seed plan');
    expect(threadNamesAfter).not.toContain('Later task');
    const notebookAfter = ok(
      await call(core, 'knowledge.notebook.list', { workspaceId }, owner.session)
    );
    const restoredGuide = (
      notebookAfter.pages as ReadonlyArray<{ readonly path: string; readonly content: string }>
    ).find((item) => item.path === 'guide.md');
    expect(restoredGuide?.content).toContain('Planting dose: 1000 ml');
    expect(restoredGuide?.content).not.toContain('Planting dose: 9999 ml');

    // Remove the source backup -> exact retry AND exact inspect still return proved outcome!
    ok(
      await call(
        core,
        'workspace.backup-remove',
        { workspaceId, backupId, confirmation: `permanently-remove-workspace-backup:${backupId}` },
        administrator.session
      )
    );
    const replayAfterRemoval = ok(
      await call(
        core,
        'workspace.backup-restore',
        {
          workspaceId,
          backupId,
          requestId: restoreRequestId,
          confirmedChoice: freshPreview.selected.canonicalChoice,
        },
        administrator.session
      )
    );
    expect(replayAfterRemoval.state).toBe('completed');
    expect(replayAfterRemoval.source.currentlyAvailable).toBe(false);
    expect(replayAfterRemoval.presentation.cameBack).toContain('no longer available');
    expect(replayAfterRemoval.presentation.cameBack).not.toContain('Seed plan');
    expect(replayAfterRemoval.presentation.notRestored).not.toContain('Later task');

    // Bare admission/capture selection is refused on recovery-finish / recovery-abandon (exact attempt required).
    const bareFinish = await call(
      core,
      'workspace.recovery-finish',
      { workspaceId, selection: { kind: 'admission', requestId: restoreRequestId } },
      administrator.session
    );
    expect(bareFinish.status).toBe(400);
    for (const operation of ['workspace.recovery-finish', 'workspace.recovery-abandon']) {
      const refused = await call(
        core,
        operation,
        {
          workspaceId,
          selection: { ...exactSelection, w7Revision: exactSelection.w7Revision + 1 },
        },
        administrator.session,
        randomUUID()
      );
      expect(refused.status).toBe(404);
    }

    await core.stop();
    const restarted = await startCore({
      dataRoot,
      mode: 'server',
      identified: true,
    });
    const inspect = { workspaceId, selection: exactSelection };
    const after = ok(
      await call(restarted, 'workspace.recovery-inspect', inspect, administrator.session)
    );
    const command = await runCliOp(restarted, adminToken, 'workspace.recovery-inspect', inspect);
    expect(command.exitCode).toBe(0);
    for (const inspected of [after, command.envelope.data]) {
      expect(inspected).toMatchObject({
        state: 'completed',
        attempt: cliRestore.attempt,
        outcome: cliRestore.outcome,
        source: { backupId, currentlyAvailable: false },
        presentation: replayAfterRemoval.presentation,
      });
    }
    await restarted.stop();
  }, 90_000);

  // ENG-RESTORE-WORDS-FP-1227, example 2; A-STO-31, A-VLT-30.
  it('keeps losses unknown, requires separate consent and reports secret review after restart', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    const { administrator, owner, setup } = seededTeam;
    await placeVaultKey(dataRoot);
    const start = () => startCore({ dataRoot, mode: 'server', identified: true });
    let core = await start();
    const { token } = ok(
      await call(
        core,
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const workspaceId = ok(
      await call(core, 'workspace.create', { name: 'Studio' }, owner.session)
    ).id;
    const target = { workspaceId, backupId: allocateEntityId('wsbak') };
    for (const name of ['Jo', 'Sam'])
      await joinWorkspace(core, workspaceId, owner, await openSession(core, name, 'sign-up'));
    const { referenceId } = ok(
      await call(
        core,
        'vault.secret-create',
        { workspaceId, secretKind: 'github-token', material: randomUUID() },
        administrator.session
      )
    );
    ok(
      await call(
        core,
        'vault.grant-create',
        { workspaceId, referenceId, injectionPath: 'runtime-env' },
        administrator.session
      )
    );
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { ...target, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    await core.stop();
    const db = workspaceGenerationPath(workspaceLiveDir(dataRoot, workspaceId), workspaceId, 1);
    const { mode } = await stat(db);
    await chmod(db, 0o600);
    await writeFile(db, 'Not a readable Workspace');
    await chmod(db, mode);

    // A failed inspection proves neither a sound backup nor damage. Keep the verified copy facts.
    const inspect = evidence.inspectWorkspaceRestoreComparison;
    const { invoke, entry } = await administratorOperations(
      dataRoot,
      administrator.userId,
      setup.record.tokenId
    );
    const preview = 'workspace.backup-restore-preview';
    try {
      vi.spyOn(evidence, 'inspectWorkspaceRestoreComparison').mockImplementationOnce(
        (root, input) =>
          inspect(root, {
            ...input,
            damageInspector: async () => {
              throw new Error('Inspection failed');
            },
          })
      );
      const failed = OPERATION_DEFINITIONS[preview].outputSchema.parse(
        await invoke(preview, target, entry)
      );
      expect(failed.selected).toMatchObject({
        backup: { backupId: target.backupId, verified: true },
        kept: {
          kind: 'unknown',
          damageDigest: null,
          requiresDamageAcceptance: false,
          damageAcceptanceLabel: null,
        },
        presentation: {
          kept: 'Not known.',
          savedSecrets: 'Not known.',
          damageConfirmationPrompt: null,
        },
        canonicalChoice: null,
        canRestore: false,
      });
      expect(failed.selected?.blockers).toContainEqual({
        code: 'damage_inspection_failed',
        message: 'The present Workspace could not be inspected. Nothing was changed. Try again.',
      });

      expect(failed.selected?.blockers).toContainEqual(
        expect.objectContaining({ code: 'saved_secrets_unknown' })
      );
      expect(failed.selected?.comesBack.some(({ kind }) => kind === 'vault-secrets')).toBe(false);
      expect(failed.selected?.presentation.comesBack).not.toMatch(
        /encrypted secrets|separate key/i
      );

      // A blocked authority projection cannot borrow the current owner's name or ID.
      vi.spyOn(evidence, 'inspectWorkspaceRestoreComparison').mockImplementationOnce(
        async (root, input) => {
          const facts = await inspect(root, input);
          return {
            ...facts,
            access: { ...facts.access, valid: false, ownerUserId: null },
            blockers: [{ code: 'access_reference_invalid', message: 'Owner not known.' }],
            canRestore: false,
          };
        }
      );
      const blocked = OPERATION_DEFINITIONS[preview].outputSchema.parse(
        await invoke(preview, target, entry)
      );
      expect(blocked.selected).toMatchObject({
        live: { ownerUserId: owner.userId },
        access: { ownerUserId: null, ownerDisplayName: null },
        canRestore: false,
        presentation: { whoCanSeeIt: 'Owner: Not known.' },
        blockers: [{ code: 'access_reference_invalid' }],
      });
    } finally {
      vi.restoreAllMocks();
      await shutdownAllCoreStorageClients({ drain: true });
      await shutdownFileWorker();
    }
    core = await start();
    const noChoice = await runCliOp(core, token, 'workspace.backup-restore', {
      ...target,
      requestId: randomUUID(),
      confirmedChoice: null,
    });
    expect(noChoice).toMatchObject({ exitCode: 2, envelope: { error: { code: 'invalid_input' } } });
    const before = ok(
      await call(core, 'workspace.backup-restore-preview', target, administrator.session)
    ).selected;
    const compare = await runCliOp(core, token, 'workspace.backup-restore-preview', target);
    expect(compare.exitCode).toBe(0);
    const cli = (compare.envelope.data as WorkspaceRestorePreview).selected!;
    expect(cli.presentation).toEqual(before.presentation);
    expect(cli.canonicalChoice).toEqual(before.canonicalChoice);
    expect(cli.presentation.notKnown).toContain('there may be other losses.');
    expect(cli.presentation.whoCanSeeIt).toContain(
      'We cannot compare this with the present access list.'
    );
    for (const name of ['Jo', 'Sam']) expect(cli.presentation.whoCanSeeIt).toContain(name);
    expect(cli.presentation.kept).toBe('the damaged original is sealed.');
    expect(cli.presentation.damageConfirmationPrompt).toBe(
      'I understand that nobody can open, download or restore the damaged original.'
    );
    expect(cli.kept.damageDigest).toBeTruthy();
    const input = { ...target, requestId: randomUUID(), confirmedChoice: cli.canonicalChoice };
    const refused = await call(core, 'workspace.backup-restore', input, administrator.session);
    expect(refused.body.code).toBe('workspace_damaged');
    const done = ok(
      await call(
        core,
        'workspace.backup-restore',
        { ...input, acceptDamagedState: cli.kept.damageDigest },
        administrator.session
      )
    );
    expect(done.state).toBe('completed');
    expect(done.predecessor.kind).toBe('as_found');
    expect(done.nextAction).toBe('review-secrets');
    expect(done.presentation.nextStep).toContain('The review itself gives nobody access.');
    await core.stop();
    core = await start();
    const { restoreOriginalKey, w7Revision } = done.attempt;
    const selection = { kind: 'attempt', restoreOriginalKey, w7Revision };
    const inspected = await runCliOp(core, token, 'workspace.recovery-inspect', {
      workspaceId,
      selection,
    });
    expect(inspected.exitCode).toBe(0);
    const after = inspected.envelope.data as WorkspaceRestoreResult;
    expect(after.presentation).toEqual(done.presentation);
    expect(after.currentState.pendingVaultConfirmations).toEqual(
      done.currentState.pendingVaultConfirmations
    );
    expect(after.outcome).toEqual(done.outcome);
    await core.stop();
  }, 90_000);

  // Real legacy stopped W7 restore across unchanged, moved, and quarantined slot layouts through both evidence and recovery owners.
  it('offers a new review for an older stop only if the original can be kept or put back', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    const { workspaceId, owner, administrator, setup } = seededTeam;
    const backupId = allocateEntityId('wsbak');
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const captured = ok(
      await call(
        core,
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    const listed = ok(await call(core, 'workspace.list', {}, administrator.session));
    const archivedRev = listed.items.find(
      (entry: { workspace: { id: string } }) => entry.workspace.id === workspaceId
    ).registryRevision as number;
    await core.stop();

    const requestId = randomUUID();
    const selection = { kind: 'admission' as const, requestId };
    const read = 'workspace.recovery-inspect';
    const { invoke, entry } = await administratorOperations(
      dataRoot,
      administrator.userId,
      setup.record.tokenId
    );
    try {
      const w7Revision = await commitStoppedLegacyRestore({
        dataRoot,
        workspaceId,
        administratorUserId: administrator.userId,
        tokenId: setup.record.tokenId,
        backupId,
        sourceManifestDigest: captured.capture.manifestDigest as string,
        requestId,
        expectedRegistryRevision: archivedRev,
      });
      const liveDir = workspaceLiveDir(dataRoot, workspaceId);
      const candidateDir = workspaceRestoreCandidateDir(dataRoot, workspaceId, w7Revision);
      const predecessorDir = workspaceRestorePredecessorDir(dataRoot, workspaceId, w7Revision);

      // 1. Unchanged: live directory intact with staged candidate only -> offers abandon leaving Workspace as it was.
      await mkdir(candidateDir, { recursive: true });
      const unchanged = OPERATION_DEFINITIONS[read].outputSchema.parse(
        await invoke(read, { workspaceId, selection }, entry)
      );
      expect(unchanged.nextAction).toBe('abandon');
      expect(unchanged.nextStep.actor).toBe('administrator');
      expect(unchanged.presentation.nextStep).toContain('leaves the Workspace as it was');
      expect(unchanged.outcome).not.toHaveProperty('needsNewReview');
      expect(JSON.stringify(unchanged)).not.toContain('Finish the restore.');

      // 2. Moved: live directory moved into predecessor slot with candidate staged -> offers abandon putting original back.
      await rename(liveDir, predecessorDir);
      const moved = OPERATION_DEFINITIONS[read].outputSchema.parse(
        await invoke(read, { workspaceId, selection }, entry)
      );
      expect(moved.nextAction).toBe('abandon');
      expect(moved.nextStep.actor).toBe('administrator');
      expect(moved.presentation.nextStep).toContain('puts the original Workspace back');
      expect(moved.outcome).not.toHaveProperty('needsNewReview');
      expect(JSON.stringify(moved)).not.toContain('Finish the restore.');

      // 3. Quarantined: contradictory layout with both live and predecessor trees present -> offers inspect only, never abandon.
      await mkdir(liveDir, { recursive: true });
      const quarantined = OPERATION_DEFINITIONS[read].outputSchema.parse(
        await invoke(read, { workspaceId, selection }, entry)
      );
      expect(quarantined.disposition).toBe('quarantined');
      expect(quarantined.nextAction).toBe('inspect');
      expect(quarantined.nextStep.actor).toBe('administrator');
      expect(quarantined.presentation.nextStep).toContain('repair the storage');
      expect(quarantined.presentation.nextStep).not.toMatch(/abandon/i);
      expect(quarantined.outcome).not.toHaveProperty('needsNewReview');
      await rm(liveDir, { recursive: true, force: true });
    } finally {
      await shutdownAllCoreStorageClients({ drain: true });
      await shutdownFileWorker();
    }
  }, 90_000);

  // A-PRT-105: an exact retry reports publication separately from the failed refresh.
  it('reports the same completed replacement while a failed reload keeps the Workspace closed', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    const { workspaceId, owner, administrator, setup } = seededTeam;
    const core = await startCore({ dataRoot, mode: 'server' });
    const target = { workspaceId, backupId: allocateEntityId('wsbak') };
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { ...target, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    await core.stop();

    const { invoke, entry, runtimeConfig } = await administratorOperations(
      dataRoot,
      administrator.userId,
      setup.record.tokenId
    );
    const reload = vi
      .spyOn(runtimeConfig, 'reloadRecoveredWorkspaceFromSql')
      .mockImplementationOnce(() => {
        throw new Error('Reload failed after publication');
      })
      .mockImplementation(() => {
        throw new Error('Reload must not run again on completed replay');
      });
    try {
      const { selected } = await invoke('workspace.backup-restore-preview', target, entry);
      expect(selected?.canRestore).toBe(true);
      const requestId = randomUUID();
      const input = { ...target, requestId, confirmedChoice: selected!.canonicalChoice! };
      const replace = () =>
        invoke('workspace.backup-restore', input, { ...entry, publicRequestId: requestId });
      await expect(replace()).rejects.toMatchObject({ status: 409, code: 'recovery_required' });
      const replay = await replace();
      expect(replay).toMatchObject({
        state: 'completed',
        attempt: { requestId },
        outcome: { kind: 'completed', toGeneration: 2 },
        currentState: { scopeAdmitted: false, currentGeneration: 2 },
      });
      expect(replay.presentation.state).toContain('closed');
      const inspected = await invoke(
        'workspace.recovery-inspect',
        {
          workspaceId,
          selection: { kind: 'admission', requestId },
        },
        entry
      );
      expect(inspected.attempt).toEqual(replay.attempt);
      expect(inspected.outcome).toEqual(replay.outcome);
      expect(inspected.currentState.scopeAdmitted).toBe(false);
      expect(inspected.nextAction).toBe(replay.nextAction);
    } finally {
      reload.mockRestore();
      await shutdownAllCoreStorageClients({ drain: true });
      await shutdownFileWorker();
    }
  }, 90_000);

  // A-POL-65: a different administrator Token of the same User cannot authorize this call.
  it('stops replacement when the acting credential is withdrawn after admission', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    const { workspaceId, owner, administrator } = seededTeam;
    const start = () => startCore({ dataRoot, mode: 'server' });
    const core = await start();
    const target = { workspaceId, backupId: allocateEntityId('wsbak') };
    const preview = 'workspace.backup-restore-preview';
    const replace = 'workspace.backup-restore';
    const { record, token } = ok(
      await call(
        core,
        'token.create',
        {
          scope: 'server-admin',
          workspaceIds: [],
          ownerUserId: administrator.userId,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        administrator.session
      )
    );
    const bearer = { authorization: `Bearer ${token}` };
    ok(
      await call(
        core,
        'workspace.backup-capture',
        { ...target, purpose: 'backup' },
        administrator.session
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    const { selected } = ok(await call(core, preview, target, bearer));
    expect(selected.canRestore).toBe(true);
    const requestId = randomUUID();
    const input = { ...target, requestId, confirmedChoice: selected.canonicalChoice };
    const session = ok(await call(core, 'credential.list', {}, administrator.session)).items.find(
      (item: { kind: string; current?: boolean }) => item.kind === 'auth-session' && item.current
    );
    expect(session?.id).toBeTruthy();
    await core.stop();

    let recheckCount = 0;
    let withdrawn = false;
    const { invoke, entry } = await administratorOperations(
      dataRoot,
      administrator.userId,
      record.tokenId,
      async () => {
        recheckCount += 1;
        // Calls 1 and 2 belong to initial admission; call 3 is the post-admission recheck before replacement writes anything.
        if (recheckCount === 3 && !withdrawn) {
          const revoked = await applyAccessTokenLifecycleOffMain(dataRoot, {
            kind: 'revoke',
            actor: { kind: 'session', userId: administrator.userId, sessionId: session.id },
            tokenId: record.tokenId,
          });
          expect(revoked).toMatchObject({
            kind: 'revoke',
            record: { tokenId: record.tokenId },
          });
          withdrawn = true;
        }
      }
    );
    try {
      await expect(
        invoke(replace, input, { ...entry, publicRequestId: requestId })
      ).rejects.toMatchObject({ status: expect.toBeOneOf([401, 403]) });
      expect(withdrawn).toBe(true);
    } finally {
      await shutdownAllCoreStorageClients({ drain: true });
      await shutdownFileWorker();
    }
    const restarted = await start();
    expect((await call(restarted, preview, target, bearer)).status).toBe(401);
    expect(
      (
        await call(
          restarted,
          'workspace.recovery-inspect',
          { workspaceId, selection: { kind: 'admission', requestId } },
          administrator.session
        )
      ).status
    ).toBe(404);
    expect(
      ok(await call(restarted, preview, target, administrator.session)).selected.canonicalChoice
    ).toEqual(selected.canonicalChoice);
    expect(ok(await call(restarted, replace, input, administrator.session)).disposition).toBe(
      'restored'
    );
    await restarted.stop();
  }, 90_000);

  // A-POL-75: revoke authority after the last storage read, before the operation returns.
  it('withholds both the backup list and the stopped request identifier after late denial', async () => {
    const dataRoot = await copyRoot(seededTeam.dataRoot);
    const {
      workspaceId,
      owner,
      administrator: { userId, session: adminSession },
      setup,
    } = seededTeam;
    const backupId = allocateEntityId('wsbak');
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const captured = ok(
      await call(
        core,
        'workspace.backup-capture',
        { workspaceId, backupId, purpose: 'backup' },
        adminSession
      )
    );
    ok(await call(core, 'workspace.archive', { workspaceId }, owner.session));
    const listed = ok(await call(core, 'workspace.list', {}, adminSession));
    const archivedRev = listed.items.find(
      (entry: { workspace: { id: string } }) => entry.workspace.id === workspaceId
    ).registryRevision as number;
    await core.stop();

    const stoppedRequest = randomUUID();
    const denial = new OperationError(
      'deployment_admin_required',
      'Administrator access required.',
      403
    );
    let denyAtCheck = Number.POSITIVE_INFINITY;
    let recheckCount = 0;
    const { invoke, entry } = await administratorOperations(
      dataRoot,
      userId,
      setup.record.tokenId,
      async () => {
        recheckCount += 1;
        if (recheckCount >= denyAtCheck) throw denial;
      }
    );
    try {
      const stoppedRev = await commitStoppedLegacyRestore({
        dataRoot,
        workspaceId,
        administratorUserId: userId,
        tokenId: setup.record.tokenId,
        backupId,
        sourceManifestDigest: captured.capture.manifestDigest as string,
        requestId: stoppedRequest,
        expectedRegistryRevision: archivedRev,
      });

      // Authorized preview returns the real backup candidate and gives the exact final check index.
      recheckCount = 0;
      const authorizedPreview = (await invoke(
        'workspace.backup-restore-preview',
        { workspaceId },
        entry
      )) as WorkspaceRestorePreview;
      expect(authorizedPreview.candidates.restorable.map((item) => item.backupId)).toContain(
        backupId
      );
      const previewChecks = recheckCount;
      expect(previewChecks).toBeGreaterThanOrEqual(2);

      // Late denial at the last recheck withholds the candidate list.
      recheckCount = 0;
      denyAtCheck = previewChecks;
      const deniedPreview = await invoke(
        'workspace.backup-restore-preview',
        { workspaceId },
        entry
      ).catch((error: unknown) => error);
      expect(deniedPreview).toBe(denial);
      expect(JSON.stringify(deniedPreview)).not.toContain(backupId);

      // Authorized stale-revision lookup of the stopped attempt returns the real 404 naming stoppedRequest.
      const staleAttemptSelection = {
        kind: 'attempt' as const,
        restoreOriginalKey: workspaceRestoreW7OriginalKey(workspaceId, userId, stoppedRequest),
        w7Revision: stoppedRev - 1,
      };
      recheckCount = 0;
      denyAtCheck = Number.POSITIVE_INFINITY;
      const authorizedMiss = await invoke(
        'workspace.recovery-inspect',
        { workspaceId, selection: staleAttemptSelection },
        entry
      ).catch((error: unknown) => error);
      expect(authorizedMiss).toBeInstanceOf(OperationError);
      expect((authorizedMiss as OperationError).status).toBe(404);
      expect((authorizedMiss as OperationError).message).toContain(stoppedRequest);
      const inspectChecks = recheckCount;
      expect(inspectChecks).toBeGreaterThanOrEqual(2);

      // Late denial at the last recheck suppresses the detailed 404 naming stoppedRequest.
      recheckCount = 0;
      denyAtCheck = inspectChecks;
      const deniedInspect = await invoke(
        'workspace.recovery-inspect',
        { workspaceId, selection: staleAttemptSelection },
        entry
      ).catch((error: unknown) => error);
      expect(deniedInspect).toBe(denial);
      expect((deniedInspect as Error).message).not.toContain(stoppedRequest);
    } finally {
      await shutdownAllCoreStorageClients({ drain: true });
      await shutdownFileWorker();
    }
  }, 90_000);
});
