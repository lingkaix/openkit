import { assertControlProductWriter } from './control-store-products.js';
import type { CoreDb } from './db.js';
import {
  type ControlPrivateWorkspaceInput,
  ControlPrivateWorkspaceInputSchema,
} from './private-workspace-codecs.js';
import {
  bindPersonalWorkspaceInDb,
  recordWorkspaceOwnerMembership,
  reservePersonalWorkspaceInDb,
} from './workspace-owner-records.js';
import { restoreInventoryCommand, restoreInventoryKey } from './workspace-restore-inventory.js';

/** Applies exactly one original Core stage inside the existing savepoint and covering FULL commit. */
export function applyControlPrivateWorkspaceInDb(
  core: CoreDb,
  raw: ControlPrivateWorkspaceInput,
  setPersonalWorkspaceId: (core: CoreDb, userId: string, workspaceId: string) => void,
  recordInventory: (
    core: CoreDb,
    intent: { verb: typeof restoreInventoryCommand; requestId: string; inputDigest: string },
    workspaceId: string,
    inventory: unknown,
    at: string
  ) => void
): string | null {
  assertControlProductWriter(core.sqlite);
  const input = ControlPrivateWorkspaceInputSchema.parse(raw);
  if (input.action === 'reserve')
    return reservePersonalWorkspaceInDb(core, input.userId, setPersonalWorkspaceId);
  if (input.action === 'register-move') {
    const { userId, inventory, memberUserIds } = input;
    if (inventory.predecessor !== null || inventory.generation !== 1 || inventory.candidate)
      throw new Error('Invalid fresh Workspace candidate inventory.');
    recordWorkspaceOwnerMembership({
      coreDb: core,
      workspaceId: inventory.workspaceId,
      ownerUserId: userId,
      memberUserIds,
      publish: false,
    });
    recordInventory(
      core,
      {
        requestId: restoreInventoryKey(inventory.workspaceId),
        verb: restoreInventoryCommand,
        inputDigest: inventory.inputHash,
      },
      inventory.workspaceId,
      inventory,
      new Date().toISOString()
    );
    return null;
  }
  if (input.action === 'bind')
    bindPersonalWorkspaceInDb(
      core,
      input.userId,
      input.expectedWorkspaceId,
      input.workspaceId,
      new Date(input.at)
    );
  else
    recordWorkspaceOwnerMembership({
      coreDb: core,
      ownerUserId: input.userId,
      workspaceId: input.workspaceId,
      now: new Date(input.at),
    });
  return null;
}
