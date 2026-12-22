import type { LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS } from '@openkit/app-api-schemas';
import { appSender } from '../generative-kernel/commands.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { IdempotencyKeyConflictError, OperationError } from '../operation-error.js';
import { ControlStoreWorkerError } from '../storage/control-store-worker-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import type { StorageWriteOperationToken } from '../storage/core-write-operation-table.js';
import { workspaceTarget } from '../storage/workspace-target.js';
import type { SupplyWrite } from './light-app-operations.js';
import { definitionOperations } from './light-app-operations.js';

const ops = definitionOperations.ops;
type Catalog = typeof LIGHT_APP_DEFINITION_OPERATION_DEFINITIONS;
type Scope = { workspaceId: string };

/** A catalog file can survive a failed Workspace commit. Inspect the revision, never reconstruct a receipt. */
export function createDefinitionOperations(dataRoot: string) {
  const client = () => getCoreStorageClient(dataRoot);
  async function target(input: Scope, context: AdmittedOperationContext, access: 'read' | 'write') {
    const db = await workspaceTarget(dataRoot, input.workspaceId, {
      access,
      signal: context.signal,
    });
    await context.recheckAdmission?.();
    return db;
  }
  const list = async (input: Scope, context: AdmittedOperationContext) =>
    client().read(
      await target(input, context, 'read'),
      ops.list,
      { input, caller: context.caller },
      { signal: context.signal }
    );
  const read = async (input: Scope & { entryId: string }, context: AdmittedOperationContext) =>
    client().read(
      await target(input, context, 'read'),
      ops.read,
      { input, caller: context.caller },
      { signal: context.signal }
    );
  async function write<I extends Scope & { expectedRevision: number }, O>(
    op: StorageWriteOperationToken<string, 'Light Apps', 'workspace', SupplyWrite<I>, O>,
    input: I,
    context: AdmittedOperationContext
  ) {
    const db = await target(input, context, 'write');
    // Admission has checked both entry ceilings. Carry the exact delegated credential, never its value.
    const delegatedCredentialId =
      context.kind === 'public' &&
      context.actor.kind === 'token' &&
      context.actor.tokenScope === 'server-admin'
        ? (context.actor.tokenId ?? null)
        : null;
    const payload = {
      caller: context.caller,
      sender: appSender(context),
      input,
      delegatedCredentialId,
    };
    try {
      return (await client().write(db, op, payload, { signal: context.signal })).value;
    } catch (error) {
      if (error instanceof IdempotencyKeyConflictError) throw error;
      const conflict = error instanceof OperationError && error.code === 'revision_conflict';
      if (error instanceof OperationError && !conflict) throw error;
      const current = await list({ workspaceId: input.workspaceId }, context).catch(() => null);
      if (conflict) {
        if (!current) throw error;
        throw new OperationError(
          'revision_conflict',
          `Light App catalog is at revision ${current.revision}.`,
          409,
          { details: { revision: current.revision }, cause: error }
        );
      }
      if (current?.revision === input.expectedRevision) throw error;
      throw new ControlStoreWorkerError(
        'commit-unknown',
        'unknown',
        undefined,
        undefined,
        undefined,
        {
          cause: error,
        }
      );
    }
  }
  return {
    'catalog.light-app-list': list,
    'catalog.light-app-read': read,
    'catalog.light-app-export': async (input, context) =>
      client().read(
        await target(input, context, 'read'),
        ops.export,
        { input, caller: context.caller },
        { signal: context.signal }
      ),
    'catalog.light-app-import': async (input, context) => {
      const { entryId, digest } = await write(ops.import, input, context);
      const { revision, versions } = await read(
        { workspaceId: input.workspaceId, entryId },
        context
      );
      const version = versions.find((v) => v.digest === digest);
      if (!version)
        throw new OperationError(
          'recovery_required',
          'The retained definition cannot be read.',
          409
        );
      return { revision, version };
    },
    'catalog.light-app-history-import': async (input, context) => {
      const { entryId } = await write(ops.history, input, context);
      const { revision, entry } = await read({ workspaceId: input.workspaceId, entryId }, context);
      return { revision, entry };
    },
    'catalog.light-app-select': async (input, context) => ({
      revision: (await write(ops.select, input, context)).revision,
    }),
    'catalog.light-app-pin': async (input, context) => ({
      revision: (await write(ops.pin, input, context)).revision,
    }),
  } satisfies FamilyImplementations<Pick<Catalog, Extract<keyof Catalog, `catalog.${string}`>>>;
}
