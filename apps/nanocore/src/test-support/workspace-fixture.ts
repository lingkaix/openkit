import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identityStorageOps } from '../auth/identity-storage.js';
import { SOURCE_BUILD_WORKER_IMAGE } from '../diagnostics/release-identity.js';
import {
  EMPTY_COMPILED_SERVER_POLICY,
  registerLoadedServerPolicy,
} from '../policy/admitted-document.js';
import { prepareDatabases } from '../storage/boot-preparation.js';
import { getCoreStorageClient, shutdownCoreStorageClient } from '../storage/core-write-entry.js';
import { ensureLayout } from '../storage/fs-layout.js';
import { EMPTY_CLOSED_THREADS, type UserStorageCaller } from '../storage/storage-caller.js';
import { coreTarget, workspaceTarget } from '../storage/workspace-target.js';
import {
  createWorkspaceOffMain,
  deriveWorkspaceInvitationId,
  readWorkspaceMemberStatusOffMain,
  removeWorkspaceMemberOffMain,
} from '../workspace/workspace-provisioning.js';
import { workspaceStorageOperations } from '../workspace/workspace-storage-operations.js';

/** One data root whose canonical Users, Workspace, and memberships were made by owner operations. */
export interface WorkspaceFixture {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly memberIds: readonly string[];
  readonly close: () => Promise<void>;
}

const caller = (userId: string): UserStorageCaller => ({
  kind: 'user',
  userId,
  isDeploymentAdministrator: false,
  closed: EMPTY_CLOSED_THREADS,
});

async function closeAndRemove(dataRoot: string): Promise<void> {
  await shutdownCoreStorageClient(dataRoot);
  rmSync(dataRoot, { recursive: true, force: true });
}

async function prepareRoot(): Promise<string> {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-workspace-fixture-'));
  ensureLayout(dataRoot);
  await prepareDatabases(dataRoot, {
    freshInitialization: true,
    releaseWorkerImage: SOURCE_BUILD_WORKER_IMAGE,
  });
  return dataRoot;
}

async function createHumanUser(dataRoot: string, userId: string, index: number): Promise<void> {
  const now = new Date();
  const reply = await getCoreStorageClient(dataRoot).write(
    coreTarget(dataRoot),
    identityStorageOps.betterAuthWrite,
    {
      kind: 'human-create',
      requireBootstrap: false,
      record: {
        id: userId,
        displayName: `Fixture User ${index + 1}`,
        email: `fixture-user-${index + 1}@example.invalid`,
        emailVerified: false,
        image: null,
        createdAt: now,
        updatedAt: now,
        kind: 'human',
        lastSeenAt: null,
        status: 'active',
        disabledAt: null,
      },
    }
  );
  if (!reply.value.ok) {
    throw new Error(`Fixture User creation was refused: ${reply.value.refusal}`);
  }
}

interface MemberOfWorkspace {
  readonly dataRoot: string;
  readonly workspaceId: string;
  readonly ownerId: string;
  readonly memberId: string;
}

/** The owner invites a person, and that person accepts. Also for a person who returns. */
export async function admitMember(input: MemberOfWorkspace): Promise<void> {
  const { dataRoot, workspaceId, ownerId, memberId } = input;
  const client = getCoreStorageClient(dataRoot);
  const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
  const requestId = randomUUID();
  const invitationId = deriveWorkspaceInvitationId(workspaceId, ownerId, requestId);
  const invitation = await client.write(target, workspaceStorageOperations.ops.invitationCreate, {
    caller: caller(ownerId),
    create: {
      workspaceId,
      invitationId,
      requestId,
      inviteeUserId: memberId,
      inviteeActive: true,
      codeDigest: null,
      expiresAt: null,
    },
  });
  await client.write(target, workspaceStorageOperations.ops.invitationAccept, {
    caller: caller(memberId),
    transition: {
      workspaceId,
      invitationId,
      requestId: randomUUID(),
      expectedRevision: invitation.value.revision,
    },
  });
}

/** The owner removes an active member. */
export async function removeMember(input: MemberOfWorkspace): Promise<void> {
  const { dataRoot, workspaceId, ownerId, memberId } = input;
  const member = await readWorkspaceMemberStatusOffMain(dataRoot, workspaceId, memberId);
  if (member?.status !== 'active') throw new Error('The person is not an active member.');
  await removeWorkspaceMemberOffMain(dataRoot, {
    caller: caller(ownerId),
    mode: 'remove',
    workspaceId,
    memberUserId: memberId,
    requestId: randomUUID(),
    expectedRevision: member.revision,
  });
}

async function createWorkspaceWithMembers(
  dataRoot: string,
  memberIds: readonly string[]
): Promise<string> {
  const [ownerUserId, ...invitedIds] = memberIds;
  if (!ownerUserId) throw new Error('A Workspace fixture needs an owner.');
  const workspace = await createWorkspaceOffMain(dataRoot, {
    caller: caller(ownerUserId),
    requestId: randomUUID(),
    name: 'Fixture Workspace',
  });
  for (const memberId of invitedIds)
    await admitMember({ dataRoot, workspaceId: workspace.id, ownerId: ownerUserId, memberId });
  return workspace.id;
}

function fixtureOf(
  dataRoot: string,
  workspaceId: string,
  memberIds: readonly string[]
): WorkspaceFixture {
  const unregisterPolicy = registerLoadedServerPolicy(dataRoot, () => EMPTY_COMPILED_SERVER_POLICY);
  let closed = false;
  return {
    dataRoot,
    workspaceId,
    memberIds,
    close: async () => {
      if (closed) return;
      closed = true;
      unregisterPolicy();
      await closeAndRemove(dataRoot);
    },
  };
}

/** Creates canonical human Users, then their active Workspace and memberships through owner operations. */
export async function createWorkspaceFixture(
  memberIds: readonly string[]
): Promise<WorkspaceFixture> {
  const dataRoot = await prepareRoot();
  try {
    for (const [index, userId] of memberIds.entries())
      await createHumanUser(dataRoot, userId, index);
    const workspaceId = await createWorkspaceWithMembers(dataRoot, memberIds);
    return fixtureOf(dataRoot, workspaceId, memberIds);
  } catch (error) {
    await closeAndRemove(dataRoot);
    throw error;
  }
}

/** Creates the one canonical local User through its production initializer, then its Workspace. */
export async function createLocalWorkspaceFixture(): Promise<WorkspaceFixture> {
  const dataRoot = await prepareRoot();
  try {
    const local = await getCoreStorageClient(dataRoot).write(
      coreTarget(dataRoot),
      identityStorageOps.localIdentityEnsure,
      { freshInitialization: true }
    );
    const memberIds = [local.value];
    const workspaceId = await createWorkspaceWithMembers(dataRoot, memberIds);
    return fixtureOf(dataRoot, workspaceId, memberIds);
  } catch (error) {
    await closeAndRemove(dataRoot);
    throw error;
  }
}
