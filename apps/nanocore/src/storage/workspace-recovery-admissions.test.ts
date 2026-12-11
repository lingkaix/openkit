// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { openAdmittedTestNanoHost } from '../test-support/admitted-nanohost.js';
import { createDemoStore, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { ensureLocalUser } from '../test-support/local-user.js';
import { replaceRecoveryJournalProof } from '../test-support/recovery-journal.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { shutdownControlStoreWorkerClient } from './control-store-worker-client.js';
import { type CoreDb, openCoreDb } from './db.js';
import { readDataRootLayoutMarker } from './fs-layout.js';
import { applyMigrations } from './migrate.js';
import { runWorkspaceRecoveryCli } from './workspace-recovery-cli.js';
import { WorkspaceRecoveryError } from './workspace-recovery-error.js';
import {
  prepareRecoveryExecution,
  type RecoveryProof,
  readRecoveryExecution,
} from './workspace-recovery-journal.js';

let root: string;
let core: CoreDb;
const requestId = randomUUID();
let original: RecoveryProof;
let target: string;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'recovery-intent-'));
  const source = join(root, 'source');
  await createDemoStore({ dataRoot: source });
  const sourceCore = openCoreDb(source);
  const owner = ensureLocalUser(sourceCore);
  recordWorkspaceOwnerMembership({
    coreDb: sourceCore,
    workspaceId: DEMO_WORKSPACE_ID,
    ownerUserId: owner,
  });
  // Stopped capture inspects existing NanoHost history; initialize the empty owner before stopping.
  await openAdmittedTestNanoHost(sourceCore);
  await shutdownControlStoreWorkerClient();
  sourceCore.sqlite.close();
  const releaseIdentityPath = join(root, 'release.json');
  writeFileSync(
    releaseIdentityPath,
    JSON.stringify({ releaseTag: 'v0.1.0-rc.11', sourceCommit: '1'.repeat(40) })
  );
  const bundle = join(root, 'bundle');
  const backupId = allocateEntityId('wsbak');
  const capture = await runWorkspaceRecoveryCli(
    [
      'capture',
      '--source-data-root',
      source,
      '--workspace-id',
      DEMO_WORKSPACE_ID,
      '--expected-source-deployment-id',
      readDataRootLayoutMarker(source).deploymentId,
      '--backup-id',
      backupId,
      '--bundle-root',
      bundle,
      '--purpose',
      'move',
    ],
    () => {},
    { releaseIdentityPath }
  );
  await runWorkspaceRecoveryCli(
    [
      'move-out',
      '--data-root',
      source,
      '--workspace-id',
      DEMO_WORKSPACE_ID,
      '--backup-id',
      backupId,
      '--bundle-root',
      bundle,
      '--expected-revision',
      String(capture.capture!.capturedRevision),
    ],
    () => {},
    { releaseIdentityPath }
  );
  target = join(root, 'target');
  core = openCoreDb(target);
  applyMigrations(core);
  const targetOwner = ensureLocalUser(core);
  core.sqlite.close();
  // Exercise the actual admission owner up to the retained prepared intent.
  await expect(
    runWorkspaceRecoveryCli(
      [
        'move-in',
        '--data-root',
        target,
        '--bundle-root',
        bundle,
        '--request-id',
        requestId,
        '--target-owner-id',
        targetOwner,
        '--member-map',
        `${owner}=${targetOwner}`,
      ],
      () => {},
      { releaseIdentityPath }
    )
  ).rejects.toMatchObject({
    code: 'recovery-required',
    message: expect.stringContaining('openkit-restore workspace abandon'),
  });
  core = openCoreDb(target);
  const admitted = readRecoveryExecution(core, requestId)!;
  expect(admitted.state).toBe('prepared');
  original = structuredClone(admitted.proof);
}, 120_000);

afterEach(() => {
  replaceRecoveryJournalProof(core.sqlite, requestId, target, original);
});
afterAll(async () => {
  core?.sqlite.close();
  await shutdownControlStoreWorkerClient();
  if (root) rmSync(root, { recursive: true, force: true });
});

/** Corrupts a genuine owner-produced record to exercise restart admission, not bundle parsing. */
function retain(input: Record<string, unknown>): void {
  replaceRecoveryJournalProof(core.sqlite, requestId, target, { ...original, input });
}
/** The owner's bounded refusal must precede recovery use of the retained authority. */
function refuses(body: () => unknown): void {
  let error: unknown;
  try {
    body();
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(WorkspaceRecoveryError);
  expect(error).toMatchObject({ code: 'recovery-required' });
}

// Target Admission And Rebinding binds the original request, owner and explicit injective map.
// Contract Evolution closes unknown authority-bearing intent, while descriptive additions are ignored.
const corruptions = [
  ['unknown command', { command: 'resume-with-grants' }],
  ['different request identity', { requestId: randomUUID() }],
  ['different owning data root', { dataRoot: '/unrelated-recovery-root' }],
  ['missing owner', { targetOwnerId: undefined }],
  ['wrong owner identity kind', { targetOwnerId: DEMO_WORKSPACE_ID }],
  ['missing explicit map', { memberMappings: undefined }],
  [
    'malformed account pair',
    {
      memberMappings: [{ sourceAccountId: DEMO_WORKSPACE_ID, targetAccountId: DEMO_WORKSPACE_ID }],
    },
  ],
  ['unknown effect-bearing input', { grantUnmappedAudiences: true }],
] as const;

describe('retained recovery admission intent', () => {
  it('reads the exact original MOVE identity and tolerates descriptive manifest annotations', () => {
    replaceRecoveryJournalProof(core.sqlite, requestId, target, {
      ...original,
      manifest: { ...original.manifest, operatorNote: 'descriptive only' },
    });
    expect(readRecoveryExecution(core, requestId)?.proof.input).toEqual(original.input);
    expect(readRecoveryExecution(core, requestId)?.proof.capture.manifestDigest).toBe(
      original.capture.manifestDigest
    );
  });

  it.each(corruptions)('refuses retained %s before restart recovery', (_name, changed) => {
    retain({ ...original.input, ...changed });
    refuses(() => readRecoveryExecution(core, requestId));
  });

  it('refuses two explicit sources that share the resolved target owner', () => {
    const input = original.input;
    if (input.command !== 'move-in') throw new Error('Expected genuine MOVE target admission.');
    retain({
      ...input,
      memberMappings: [
        ...input.memberMappings,
        { sourceAccountId: allocateEntityId('usr'), targetAccountId: input.targetOwnerId },
      ],
    });
    refuses(() => readRecoveryExecution(core, requestId));
  });

  it('refuses a retained capture identity that contradicts the original manifest', () => {
    replaceRecoveryJournalProof(core.sqlite, requestId, target, {
      ...original,
      capture: { ...original.capture, backupId: allocateEntityId('wsbak') },
    });
    refuses(() => readRecoveryExecution(core, requestId));
  });

  it('refuses malformed intent before the existing writer persists ownership', () => {
    core.sqlite.exec('BEGIN');
    try {
      const invalidId = randomUUID();
      const invalidCandidate = join(
        `${target}.workspace-recovery-${invalidId}`,
        'workspaces',
        DEMO_WORKSPACE_ID
      );
      const proof = {
        ...original,
        input: { ...original.input, requestId: invalidId, command: 'resume-with-grants' },
      } as unknown as RecoveryProof;
      refuses(() => prepareRecoveryExecution(core, invalidId, invalidCandidate, proof));
      expect(
        core.sqlite
          .prepare(
            `SELECT 1 FROM control_execution_steps WHERE json_extract(invocation_json,'$.carriage.requestId')=?`
          )
          .get(invalidId)
      ).toBeUndefined();
    } finally {
      core.sqlite.exec('ROLLBACK');
    }
  });
});
