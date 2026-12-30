import { ResourceCatalogIdSchema, ResourceDigestSchema } from '@openkit/config-schema';
import {
  type LightAppAdmittedSchema,
  LightAppAdmittedSchemaSchema,
  type LightAppDefinitionSource,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  CatalogConflictError,
  CatalogInputError,
  CatalogIntegrityError,
  CatalogNotFoundError,
} from '../catalog/resource-catalog.js';
import { OperationError } from '../operation-error-core.js';
import {
  StorageOperationRefusalError,
  type StorageReadTx,
} from '../storage/core-write-operation-table.js';
import { resolveWorkspaceLightAppDefinition } from './light-app-catalog.js';
import { assertSafeSchemaEvolution } from './schema.js';

export const selection = {
  entryId: ResourceCatalogIdSchema,
  digest: ResourceDigestSchema.optional(),
};

export function catalogCall<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof CatalogConflictError)
      throw new StorageOperationRefusalError('revision_conflict', undefined, { cause: error });
    if (error instanceof OperationError && error.code === 'config_revision_conflict')
      throw new StorageOperationRefusalError('revision_conflict', undefined, { cause: error });
    if (error instanceof OperationError && error.code === 'recovery_required')
      throw new StorageOperationRefusalError('recovery_required', undefined, { cause: error });
    if (error instanceof CatalogNotFoundError)
      throw new StorageOperationRefusalError('not_found', undefined, { cause: error });
    if (error instanceof CatalogInputError)
      throw new StorageOperationRefusalError('validation_failed', undefined, { cause: error });
    if (error instanceof CatalogIntegrityError || error instanceof z.ZodError)
      throw new StorageOperationRefusalError('recovery_required', undefined, { cause: error });
    throw error;
  }
}

/** Resolve only on a new write. A repeat must not follow a later default or pin. */
export function selectedSchema(
  dataRoot: string,
  input: { workspaceId: string; entryId: string; digest?: string | undefined },
  appId: string,
  schemaRevision: number,
  previous?: LightAppAdmittedSchema,
  workspaceTx?: StorageReadTx
): { schema: LightAppAdmittedSchema; source: LightAppDefinitionSource } {
  if (!workspaceTx) {
    throw new StorageOperationRefusalError('recovery_required', {
      owner: 'Light Apps',
      check: 'workspace-catalog-tx',
      stage: 'execute',
    });
  }
  const { entryId, workspaceId, digest } = input;
  const selected = catalogCall(() =>
    resolveWorkspaceLightAppDefinition({
      dataRoot,
      workspaceId,
      entryId,
      ...(digest === undefined ? {} : { digest }),
      tx: workspaceTx,
    })
  );
  const schema = LightAppAdmittedSchemaSchema.parse({
    ...selected.definition,
    appId,
    schemaRevision,
  });
  if (previous) assertSafeSchemaEvolution(schema, previous);
  return { schema, source: { entryId, digest: selected.version.digest } };
}
