/**
 * Final joined real-Core + real-Host golden-path stage: after the existing proof is saved, backs up
 * W1, advances and prunes its accepted base on the Host, restores W1, continues in the offered
 * earlier directory to recover deleted and added files against the pre-restore accepted base, and
 * permanently deletes W1 while proving every storage of W1 is gone from the Host and W2's retained
 * file bytes on the Host survive unchanged.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const RESTORE_EXTRA_FILENAME = 'restore-extra.txt';
export const RESTORE_EXTRA_MARKER = 'golden-restore-extra-v1';
export const RESTORE_CONTINUED_FILENAME = 'restore-continued.txt';
export const RESTORE_CONTINUED_MARKER = 'golden-restore-continued-v1';
export const PERSISTENT_VOLUME_ROOT = '/var/lib/openkit/nanohost-work';

const RESTORE_STUB_PHASES = new Set(['restore-advance', 'restore-prune', 'restore-continue']);

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

/** Whether the scripted provider stub delegates this phase to the restore stage. */
export function isRestoreStubPhase(phase) {
  return RESTORE_STUB_PHASES.has(phase);
}

/** Next scripted tool call or final answer for one of the three restore-stage Turns. */
export function answerRestoreStubPhase(phase, step, body, { filename, marker }) {
  const result = body.messages.findLast((message) => message.role === 'tool');
  let toolResult;
  if (step > 0) {
    assert.ok(result, 'A real tool result must precede the next step');
    toolResult = result;
  }
  if (phase === 'restore-advance') {
    if (step === 0)
      return {
        tool: {
          name: 'write',
          arguments: { path: RESTORE_EXTRA_FILENAME, content: RESTORE_EXTRA_MARKER },
        },
      };
    assert.match(JSON.stringify(result.content), /success|wrote/i, 'Write must succeed');
    return { text: 'GOLDEN RESTORE ADVANCE OK', toolResult };
  }
  if (phase === 'restore-prune') {
    return { text: 'GOLDEN RESTORE PRUNE OK' };
  }
  if (phase === 'restore-continue') {
    if (step === 0)
      return {
        tool: {
          name: 'bash',
          arguments: {
            command: `cat ${filename} && printf '\\n' && cat ${RESTORE_EXTRA_FILENAME} && rm ${filename} && printf '%s' '${RESTORE_CONTINUED_MARKER}' > ${RESTORE_CONTINUED_FILENAME}`,
          },
        },
      };
    const seen = JSON.stringify(result.content);
    assert.ok(
      seen.includes(marker) && seen.includes(RESTORE_EXTRA_MARKER),
      'Continue after restore must see both files from the earlier directory'
    );
    return { text: 'GOLDEN RESTORE CONTINUE OK', toolResult };
  }
  assert.fail(`Unexpected restore stub phase: ${phase}`);
}

/** Finds the single regular file matching `targetName` inside one Host association's `volumes/` tree. */
async function findVolumeFile(associationDir, targetName) {
  const volumesDir = path.join(associationDir, 'volumes');
  const entries = await fs.readdir(volumesDir, { recursive: true, withFileTypes: true });
  const matches = entries
    .filter((entry) => entry.isFile() && entry.name === targetName)
    .map((entry) => path.join(entry.parentPath, entry.name));
  assert.equal(
    matches.length,
    1,
    `Expected exactly one ${targetName} inside ${volumesDir} on the Host (found ${matches.length})`
  );
  return matches[0];
}

/**
 * Runs the final restore, continue-in-earlier-directory, and delete stage after `result.json` is saved.
 */
export async function runRestoreContinueDeleteStage(
  {
    operation,
    turn,
    startTask,
    endOfTurn,
    assertCompletedTurnReply,
    until,
    setPhase,
    setSelector,
    save,
    evidence,
    secrets,
    ownerCookie,
    appOrigin,
    filename,
    marker,
  },
  {
    w1,
    w1FirstTurnId,
    w1StorageRef,
    w2,
    w2StorageRef,
    volumeRoot = PERSISTENT_VOLUME_ROOT,
    retain = true,
  }
) {
  const startedAtMs = Date.now();
  const ownerCredentials = { cookie: ownerCookie, origin: appOrigin };
  const asOwner = (id, input = {}, requestId = input.requestId) =>
    operation(id, input, retain, ownerCredentials, requestId);

  const waitNoLiveWorkers = (label, workspaceId) =>
    until(
      label,
      async () => (await asOwner('worker.list', { workspaceId })).items.length === 0,
      Boolean
    );

  const archiveWorkspace = async (label, workspaceId) => {
    const archiveRequestId = randomUUID();
    await until(
      label,
      async () => (await asOwner('workspace.archive', { workspaceId }, archiveRequestId)).state,
      (state) => state === 'archived'
    );
  };

  const acceptReview = async (label, workspaceId, threadId, turnId) => {
    const changes = await asOwner('sync.turn-changes', { workspaceId, threadId, turnId });
    assert.ok(changes.review?.reviewId, `${label} must have an open file review to accept`);
    await asOwner('sync.review-decide', {
      workspaceId,
      reviewId: changes.review.reviewId,
      decision: 'accepted',
      requestId: randomUUID(),
    });
    return changes.review.reviewId;
  };

  setPhase('restore-stage-backup');
  setSelector(w1);
  await waitNoLiveWorkers('W1 workers idle before backup', w1.workspaceId);
  await acceptReview('W1 first-turn', w1.workspaceId, w1.threadId, w1FirstTurnId);

  const backupId = `wsbak_${randomUUID().replace(/^(.{14})./, '$17')}`;
  const captureRequestId = randomUUID();
  await until(
    'W1 backup capture',
    async () =>
      (
        await asOwner(
          'workspace.backup-capture',
          { workspaceId: w1.workspaceId, backupId, purpose: 'backup' },
          captureRequestId
        )
      ).disposition,
    (disposition) => disposition === 'sealed'
  );

  // Advance W1 past the backup, accept the new base, and run one unchanged Turn so the real Host
  // updates its retained selection to the newer accepted base and prunes the backup's base.
  const advanceTurn = await turn(
    'restore-advance',
    'GOLDEN RESTORE ADVANCE OK',
    `Write ${RESTORE_EXTRA_FILENAME} in the retained Workspace, then answer.`
  );
  setPhase('restore-advance-accept');
  await acceptReview('W1 restore-advance', w1.workspaceId, w1.threadId, advanceTurn.id);
  await turn('restore-prune', 'GOLDEN RESTORE PRUNE OK', 'Reply without changing any file.');

  setPhase('restore-archive-and-restore');
  await waitNoLiveWorkers('W1 workers idle before restore', w1.workspaceId);
  await archiveWorkspace('W1 archive before restore', w1.workspaceId);
  const target = { workspaceId: w1.workspaceId, backupId };
  const { selected } = await asOwner('workspace.backup-restore-preview', target);
  assert.equal(selected.canRestore, true, 'The selected backup must be restorable');
  assert.partialDeepStrictEqual(selected.canonicalChoice, target);
  const restored = await asOwner('workspace.backup-restore', {
    ...target,
    requestId: randomUUID(),
    confirmedChoice: selected.canonicalChoice,
  });
  assert.equal(restored.disposition, 'restored', 'Backup restore must succeed');

  const offered = await asOwner('thread.read', {
    workspaceId: w1.workspaceId,
    threadId: w1.threadId,
  });
  assert.equal(
    offered.earlierDirectory?.status,
    'available',
    'Restored Thread must offer its earlier directory'
  );
  assert.equal(
    offered.earlierDirectory.choice?.storageRef,
    w1StorageRef,
    'Restored earlierDirectory offer must name the earlier Host storage'
  );

  const continuedObserved = await startTask(
    'restore-continue',
    `Read ${filename} and ${RESTORE_EXTRA_FILENAME}, remove ${filename}, write ${RESTORE_CONTINUED_FILENAME}, then answer.`,
    { workerStorageChoice: offered.earlierDirectory.choice },
    ownerCredentials
  );
  const continuedTurn = await assertCompletedTurnReply(
    'restore-continue',
    await endOfTurn('restore-continue', continuedObserved, ownerCredentials),
    'GOLDEN RESTORE CONTINUE OK',
    ownerCredentials
  );

  setPhase('restore-continue-verify');
  const continuedChanges = await asOwner('sync.turn-changes', {
    workspaceId: w1.workspaceId,
    threadId: w1.threadId,
    turnId: continuedTurn.id,
  });
  assert.equal(continuedChanges.status, 'changed', 'Continued Turn must collect file changes');
  assert.equal(
    continuedChanges.comparisonScope,
    'accepted_before_restore',
    'Core must recover collection against the accepted files from before the backup after Host pruning'
  );
  const actualPaths = continuedChanges.changedPaths
    .map(({ path: filePath, status }) => [filePath, status])
    .sort(([left], [right]) => left.localeCompare(right));
  assert.deepEqual(
    actualPaths,
    [
      [filename, 'deleted'],
      [RESTORE_CONTINUED_FILENAME, 'added'],
      [RESTORE_EXTRA_FILENAME, 'added'],
    ],
    'Restored collection must report deleted pre-backup files and added pre/post-restore files truthfully'
  );

  const afterContinueThread = await asOwner('thread.read', {
    workspaceId: w1.workspaceId,
    threadId: w1.threadId,
  });
  assert.equal(
    afterContinueThread.earlierDirectory,
    undefined,
    'Continuing in the earlier directory must clear the one-time earlierDirectory offer'
  );

  setPhase('restore-delete-and-verify');
  await waitNoLiveWorkers('W1 workers idle before delete', w1.workspaceId);
  await archiveWorkspace('W1 archive before delete', w1.workspaceId);

  // Inspect W1's Host storages and W2's retained file bytes on the Host BEFORE deleting W1 so that
  // post-deletion absence and immutability are proved against real observed prior Host state.
  const w1EnvsBeforeDelete = (
    await operation('worker-environment.list', { workspaceId: w1.workspaceId }, retain)
  ).items;
  const w1StorageRefs = [...new Set(w1EnvsBeforeDelete.map((item) => item.storageRef))];
  assert.ok(
    w1StorageRefs.includes(w1StorageRef),
    'W1 must still list its earlier Host storage before permanent deletion'
  );
  for (const ref of w1StorageRefs) {
    assert.ok(
      (await fs.lstat(path.join(volumeRoot, sha256Hex(ref)))).isDirectory(),
      `W1 Host storage directory for ${ref} must exist on the Host before deletion`
    );
  }
  const w2Dir = path.join(volumeRoot, sha256Hex(w2StorageRef));
  assert.ok(
    (await fs.lstat(w2Dir)).isDirectory(),
    'The other Workspace storage directory must exist on the Host before W1 deletion'
  );
  const w2FilePath = await findVolumeFile(w2Dir, filename);
  const w2BytesBefore = await fs.readFile(w2FilePath);
  assert.deepEqual(
    w2BytesBefore,
    Buffer.from(marker),
    'The other Workspace retained file bytes on the Host must equal the marker before W1 deletion'
  );

  const listed = await asOwner('workspace.list', {});
  const w1Listed = listed.items.find((entry) => entry.workspace?.id === w1.workspaceId);
  assert.ok(w1Listed, 'Archived W1 must appear in workspace.list before deletion');
  const expectedRegistryRevision = w1Listed.registryRevision;
  const deleteRequestId = randomUUID();
  const deleteInput = {
    workspaceId: w1.workspaceId,
    requestId: deleteRequestId,
    expectedRegistryRevision,
    confirmation: `permanently-delete-workspace:${w1.workspaceId}:${expectedRegistryRevision}`,
  };
  await until(
    'W1 permanent deletion and Host storage purge',
    async () => (await asOwner('workspace.delete', deleteInput, deleteRequestId)).deletion?.phase,
    (deletionPhase) => deletionPhase === 'cleaned'
  );

  for (const ref of w1StorageRefs) {
    const key = sha256Hex(ref);
    await assert.rejects(
      fs.lstat(path.join(volumeRoot, key)),
      { code: 'ENOENT' },
      `Deleted Workspace storage directory for ${ref} must be removed from the Host`
    );
    assert.ok(
      (await fs.lstat(path.join(volumeRoot, `.purged-${key}`))).isFile(),
      `Host must keep the purge proof for deleted Workspace storage ${ref}`
    );
  }
  assert.ok(
    (await fs.lstat(w2Dir)).isDirectory(),
    'The other Workspace storage directory must survive on the Host'
  );
  const w2BytesAfter = await fs.readFile(w2FilePath);
  assert.deepEqual(
    w2BytesAfter,
    Buffer.from(marker),
    'The other Workspace retained file bytes on the Host must stay unchanged after W1 deletion'
  );

  const w2After = (
    await operation('worker-environment.list', { workspaceId: w2.workspaceId }, retain)
  ).items;
  assert.equal(w2After.length, 1, 'The other Workspace must still keep its Host storage');
  assert.equal(
    w2After[0].storageRef,
    w2StorageRef,
    'The other Workspace storage identity must stay unchanged'
  );

  const durationMs = Date.now() - startedAtMs;
  const summary = {
    status: 'passed',
    durationMs,
    backupId,
    restoredWorkspaceId: w1.workspaceId,
    continuedTurnId: continuedTurn.id,
    comparisonScope: continuedChanges.comparisonScope,
    changedPaths: actualPaths,
    purgedStorageRefs: w1StorageRefs,
    survivingWorkspaceId: w2.workspaceId,
    survivingStorageRef: w2StorageRef,
    survivingFileSha256: sha256Hex(w2BytesAfter),
  };
  if (retain) await save(path.join(evidence, 'restore-continue-delete.json'), summary, secrets);
  return summary;
}

/** Proves the restore-continue-delete stage oracle, phase tracking, and stub phases against stand-ins. */
export async function checkRestoreContinueDeleteStage({
  root,
  stub,
  filename,
  marker,
  withFixtureContext,
  stageDeps,
  getPhase,
  setPhase,
}) {
  const realFetch = globalThis.fetch;
  const w1 = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000101',
    threadId: 'th_00000000-0000-7000-8000-000000000102',
  };
  const w2 = {
    workspaceId: 'ws_00000000-0000-7000-8000-000000000201',
    threadId: 'th_00000000-0000-7000-8000-000000000202',
  };
  const w1FirstTurnId = 'tu_00000000-0000-7000-8000-000000000103';
  const w1StorageRef = 'wst_00000000-0000-7000-8000-000000000104';
  const w1ExtraStorageRef = 'wst_00000000-0000-7000-8000-000000000105';
  const w2StorageRef = 'wst_00000000-0000-7000-8000-000000000204';
  const volumeRoot = path.join(root, 'restore-stage-volumes');
  const w1Dir = path.join(volumeRoot, sha256Hex(w1StorageRef));
  const w1ExtraDir = path.join(volumeRoot, sha256Hex(w1ExtraStorageRef));
  const w1Purged = path.join(volumeRoot, `.purged-${sha256Hex(w1StorageRef)}`);
  const w1ExtraPurged = path.join(volumeRoot, `.purged-${sha256Hex(w1ExtraStorageRef)}`);
  const w2Dir = path.join(volumeRoot, sha256Hex(w2StorageRef));
  const w2VolumeFile = path.join(w2Dir, 'volumes', sha256Hex('vol_w2'), filename);

  await withFixtureContext(async () => {
    const runStage = async (overrides = {}) => {
      await fs.rm(volumeRoot, { recursive: true, force: true });
      if (!overrides.omitW1DirBeforeDelete) await fs.mkdir(w1Dir, { recursive: true });
      if (overrides.includeExtraW1Storage) await fs.mkdir(w1ExtraDir, { recursive: true });
      await fs.mkdir(path.dirname(w2VolumeFile), { recursive: true });
      await fs.writeFile(w2VolumeFile, overrides.corruptW2Before ? 'wrong' : marker);
      let turnCount = 0;
      let currentTurnId = null;
      let currentReply = '';
      let capturedId;
      let reviewedChoice;
      let restored = false;
      let continued = false;
      let deletePolls = 0;
      const seenOps = [];
      const expectedChoice = {
        kind: 'selected',
        storageRef: w1StorageRef,
        expectedRevision: 4,
        purpose: 'work',
        reuseWorkSlotRef: 'wsl_0123456789abcdef0123456789abcdef',
      };
      globalThis.fetch = async (url, init) => {
        const id = new URL(url).pathname.split('/').at(-1);
        const input = JSON.parse(init.body ?? '{}');
        const headers = new Headers(init.headers);
        seenOps.push(id);
        if (id === 'worker.list')
          return Response.json({ workspaceId: input.workspaceId, items: [] });
        if (id === 'sync.turn-changes') {
          if (input.turnId === w1FirstTurnId)
            return Response.json({ review: { reviewId: 'rev_first' } });
          if (continued)
            return Response.json(
              overrides.continuedChanges ?? {
                status: 'changed',
                comparisonScope: 'accepted_before_restore',
                changedPaths: [
                  { path: RESTORE_CONTINUED_FILENAME, status: 'added' },
                  { path: filename, status: 'deleted' },
                  { path: RESTORE_EXTRA_FILENAME, status: 'added' },
                ],
              }
            );
          return Response.json({ review: { reviewId: 'rev_advance' } });
        }
        if (id === 'sync.review-decide') {
          assert.equal(headers.get('cookie'), 'session=fixture-owner');
          assert.equal(input.decision, 'accepted');
          return Response.json({ ok: true });
        }
        if (id === 'workspace.backup-capture') {
          capturedId = input.backupId;
          assert.equal('requestId' in input, false, 'backup-capture body must omit requestId');
          assert.ok(
            headers.get('x-openkit-request-id'),
            'backup-capture must send requestId header'
          );
          return Response.json({ disposition: 'sealed' });
        }
        if (id === 'turn.start') {
          currentTurnId = `tu_restore_${++turnCount}`;
          currentReply =
            getPhase() === 'restore-advance'
              ? 'GOLDEN RESTORE ADVANCE OK'
              : 'GOLDEN RESTORE PRUNE OK';
          return Response.json({ id: currentTurnId });
        }
        if (id === 'task.start') {
          assert.deepEqual(input.workerStorageChoice, expectedChoice);
          continued = true;
          currentTurnId = `tu_restore_${++turnCount}`;
          currentReply = 'GOLDEN RESTORE CONTINUE OK';
          return Response.json({ turn: { id: currentTurnId }, state: 'queued' }, { status: 202 });
        }
        if (id === 'turn.read') {
          return Response.json({
            id: input.turnId,
            status: 'completed',
            agentId: 'agent_pi',
            error: null,
          });
        }
        if (id === 'thread.items') {
          return Response.json({
            items: [
              {
                turnId: currentTurnId,
                type: 'assistant-message',
                status: 'completed',
                text: currentReply,
              },
            ],
            nextCursor: null,
          });
        }
        if (id === 'workspace.archive') {
          assert.equal('requestId' in input, false, 'workspace.archive body must omit requestId');
          assert.ok(headers.get('x-openkit-request-id'), 'workspace.archive must send header');
          return Response.json({ workspaceId: input.workspaceId, state: 'archived' });
        }
        if (id === 'workspace.backup-restore-preview') {
          assert.deepEqual(input, { workspaceId: w1.workspaceId, backupId: capturedId });
          reviewedChoice = { ...input, targetGeneration: 3, targetRegistryRevision: 4 };
          return Response.json({ selected: { canRestore: true, canonicalChoice: reviewedChoice } });
        }
        if (id === 'workspace.backup-restore') {
          assert.ok(reviewedChoice);
          assert.equal(restored, false);
          assert.ok(input.requestId);
          assert.equal(headers.get('x-openkit-request-id'), input.requestId);
          assert.deepEqual(input, {
            workspaceId: w1.workspaceId,
            backupId: capturedId,
            requestId: input.requestId,
            confirmedChoice: reviewedChoice,
          });
          if (overrides.failRestore) return Response.json({ disposition: 'failed' });
          restored = true;
          return Response.json({ disposition: 'restored' });
        }
        if (id === 'thread.read') {
          if (restored && !continued) {
            return Response.json({
              id: w1.threadId,
              earlierDirectory: { status: 'available', choice: expectedChoice },
            });
          }
          return Response.json({ id: w1.threadId });
        }
        if (id === 'workspace.list') {
          return Response.json({
            items: [{ workspace: { id: w1.workspaceId }, registryRevision: 7 }],
          });
        }
        if (id === 'workspace.delete') {
          assert.equal(input.confirmation, `permanently-delete-workspace:${w1.workspaceId}:7`);
          deletePolls += 1;
          if (deletePolls === 1) return Response.json({ deletion: { phase: 'deleted' } });
          if (!overrides.leaveW1Dir) await fs.rm(w1Dir, { recursive: true, force: true });
          if (!overrides.omitPurgeProof) await fs.writeFile(w1Purged, '{}');
          if (overrides.includeExtraW1Storage) {
            if (!overrides.leaveExtraW1Dir)
              await fs.rm(w1ExtraDir, { recursive: true, force: true });
            await fs.writeFile(w1ExtraPurged, '{}');
          }
          if (overrides.removeW2Dir) await fs.rm(w2Dir, { recursive: true, force: true });
          if (overrides.alterW2After) await fs.writeFile(w2VolumeFile, 'mutated');
          return Response.json({ deletion: { phase: 'cleaned' } });
        }
        if (id === 'worker-environment.list') {
          if (input.workspaceId === w1.workspaceId) {
            const items = [{ storageRef: w1StorageRef }];
            if (overrides.includeExtraW1Storage) items.push({ storageRef: w1ExtraStorageRef });
            return Response.json({ items });
          }
          assert.equal(input.workspaceId, w2.workspaceId);
          return Response.json({
            items: overrides.dropW2Listing ? [] : [{ storageRef: w2StorageRef }],
          });
        }
        assert.fail(`Unexpected operation in restore stage self-check: ${id}`);
      };
      const summary = await runRestoreContinueDeleteStage(stageDeps(), {
        w1,
        w1FirstTurnId,
        w1StorageRef,
        w2,
        w2StorageRef,
        volumeRoot,
        retain: false,
      });
      return { summary, seenOps };
    };

    try {
      const passed = await runStage({ includeExtraW1Storage: true });
      assert.equal(passed.summary.comparisonScope, 'accepted_before_restore');
      assert.deepEqual(passed.summary.purgedStorageRefs, [w1StorageRef, w1ExtraStorageRef]);
      assert.equal(passed.summary.survivingFileSha256, sha256Hex(marker));
      assert.ok(passed.summary.durationMs >= 0);
      assert.ok(passed.seenOps.includes('workspace.backup-restore'));
      assert.ok(passed.seenOps.includes('task.start'));
      assert.ok(passed.seenOps.includes('workspace.delete'));

      // Phase tracking: failures in restore, post-Turn checks, and deletion report their own phase.
      await assert.rejects(runStage({ failRestore: true }), /Backup restore must succeed/);
      assert.equal(getPhase(), 'restore-archive-and-restore');

      await assert.rejects(
        runStage({
          continuedChanges: {
            status: 'changed',
            comparisonScope: 'since_last_accepted',
            changedPaths: [
              { path: filename, status: 'deleted' },
              { path: RESTORE_CONTINUED_FILENAME, status: 'added' },
              { path: RESTORE_EXTRA_FILENAME, status: 'added' },
            ],
          },
        }),
        /accepted_before_restore/
      );
      assert.equal(getPhase(), 'restore-continue-verify');

      await assert.rejects(
        runStage({
          continuedChanges: {
            status: 'changed',
            comparisonScope: 'accepted_before_restore',
            changedPaths: [{ path: RESTORE_CONTINUED_FILENAME, status: 'added' }],
          },
        }),
        /deleted pre-backup files/
      );
      assert.equal(getPhase(), 'restore-continue-verify');

      await assert.rejects(runStage({ omitW1DirBeforeDelete: true }), /ENOENT/);
      assert.equal(getPhase(), 'restore-delete-and-verify');
      await assert.rejects(runStage({ corruptW2Before: true }), /before W1 deletion/);
      assert.equal(getPhase(), 'restore-delete-and-verify');
      await assert.rejects(runStage({ leaveW1Dir: true }), /removed from the Host/);
      assert.equal(getPhase(), 'restore-delete-and-verify');
      await assert.rejects(
        runStage({ includeExtraW1Storage: true, leaveExtraW1Dir: true }),
        /removed from the Host/
      );
      await assert.rejects(runStage({ omitPurgeProof: true }), /ENOENT/);
      await assert.rejects(runStage({ removeW2Dir: true }), /ENOENT/);
      await assert.rejects(runStage({ alterW2After: true }), /stay unchanged after W1 deletion/);
      assert.equal(getPhase(), 'restore-delete-and-verify');
      await assert.rejects(runStage({ dropW2Listing: true }), /keep its Host storage/);

      // Exercise the new stub phases against real HTTP SSE responses.
      const provider = await stub();
      try {
        const tools = ['write', 'read', 'bash'].map((name) => ({
          type: 'function',
          function: { name, description: name },
        }));
        const ask = async (content) =>
          realFetch(`http://127.0.0.1:${provider.address().port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              model: 'fixture',
              tools,
              messages: content ? [{ role: 'tool', content }] : [],
            }),
          });
        setPhase('restore-advance');
        assert.ok((await (await ask(null)).text()).includes(RESTORE_EXTRA_FILENAME));
        assert.ok(
          (await (await ask('Successfully wrote file')).text()).includes(
            'GOLDEN RESTORE ADVANCE OK'
          )
        );
        setPhase('restore-prune');
        assert.ok((await (await ask(null)).text()).includes('GOLDEN RESTORE PRUNE OK'));
        setPhase('restore-continue');
        assert.ok((await (await ask(null)).text()).includes(`rm ${filename}`));
        assert.ok(
          (await (await ask(`${marker}\n${RESTORE_EXTRA_MARKER}`)).text()).includes(
            'GOLDEN RESTORE CONTINUE OK'
          )
        );
        // Missing earlier file output must fail the stub loudly with HTTP 500.
        assert.ok((await (await ask(null)).text()).includes(`rm ${filename}`));
        assert.equal((await ask(marker)).status, 500);
      } finally {
        await new Promise((resolve) => provider.close(resolve));
      }
      console.log(
        'Golden path restore-continue-delete self-check PASS: pre-delete look, W2 exact bytes, phase names, backup/prune/restore/earlierDirectory/deleted+added recovery, Host purge'
      );
    } finally {
      await fs.rm(volumeRoot, { recursive: true, force: true });
      globalThis.fetch = realFetch;
    }
  });
}
