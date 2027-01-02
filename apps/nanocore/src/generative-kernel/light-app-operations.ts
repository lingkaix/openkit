import {
  CatalogProducerSchema,
  LightAppDefinitionEntryRecordSchema,
  LightAppDefinitionPinRecordSchema,
  LightAppDefinitionVersionRecordSchema,
  type ResourceCatalogDocument,
  ResourceCatalogIdSchema,
  ResourceDigestSchema,
} from '@openkit/config-schema';
import { ConfigReadSetSchema } from '@openkit/config-schema/config-identity';
import { RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { sha256CanonicalJson } from '@openkit/protocol/digest';
import { LightAppSchemaInputSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { appendAuditEvent, prepareAuditEvent } from '../audit-events.js';
import {
  publishSupplyCatalogDocumentInTx,
  readSupplyCatalogDocumentInTx,
  reviewedSupplyHistoryInTx,
  supplyCatalogConfigKey,
  supplyReadSetInTx,
} from '../catalog/supply-catalog-sql.js';
import { assertS2ConfigWriteAdmitted } from '../config/boot-config.js';
import { hasAnyConfigHeadInTx } from '../config/config-spine-sql.js';
import { OperationError } from '../operation-error-core.js';
import {
  authorizeSupplyPublicationInTx,
  recheckSupplyPublication,
} from '../policy/config-publication-authority.js';
import type { SupplyPublicationOperation } from '../policy/config-scope-authority.js';
import {
  type StoragePolicyActor,
  StoragePolicyActorSchema,
} from '../policy/permission-decisions.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
  type StorageReadContext,
  type StorageReadTx,
  type StorageWriteContext,
} from '../storage/core-write-operation-table.js';
import {
  authorize,
  executionIdentity,
  parseRead,
  parseWrite,
  type Read,
  type Sender,
  type Write,
  workspaceSubject,
} from './app-operations.js';
import { catalogCall } from './definition.js';
import {
  DefinitionExportSchema,
  exportWorkspaceLightAppDefinition,
  listWorkspaceLightAppDefinitions,
  prepareDefinitionDefault,
  prepareDefinitionHistory,
  prepareDefinitionImport,
  prepareDefinitionPin,
  readWorkspaceLightAppDefinition,
} from './light-app-catalog.js';

const command = { requestId: RequestIdSchema, expectedReadSet: ConfigReadSetSchema };
type Command = Scope & { requestId: string; expectedReadSet: z.output<typeof ConfigReadSetSchema> };
const workspace = { workspaceId: WorkspaceIdSchema };
const entry = { ...workspace, entryId: ResourceCatalogIdSchema };
const revision = z.int().nonnegative();
const digest = ResourceDigestSchema;
const published = z.strictObject({
  entryId: ResourceCatalogIdSchema,
  revision,
  digest: digest.nullable(),
});
type Scope = { workspaceId: string };

function root(ctx: StorageReadContext | StorageWriteContext) {
  if (!ctx.dataRoot) throw new StorageOperationRefusalError('unavailable');
  return ctx.dataRoot;
}

function assertLightAppRootWriteAdmitted(
  tx: StorageReadTx,
  dataRoot: string,
  check: string,
  stage: 'authorize' | 'handler'
): void {
  const hasAnyHead = hasAnyConfigHeadInTx(tx);
  try {
    assertS2ConfigWriteAdmitted(dataRoot, hasAnyHead);
  } catch (error) {
    if (
      error instanceof OperationError &&
      (error.code === 'unconverted_mixed_root' ||
        error.code === 'unconverted_root_requires_stopped_conversion')
    ) {
      throw new StorageOperationRefusalError(
        error.code,
        { owner: 'Light Apps', check, stage },
        { cause: error }
      );
    }
    throw error;
  }
}
function read<I extends Scope, O>(
  op: string,
  schema: z.ZodType<I>,
  output: z.ZodType<O>,
  project: (
    input: I & { dataRoot: string; catalog: ResourceCatalogDocument },
    ctx: StorageReadContext
  ) => O
) {
  return {
    kind: 'read',
    op,
    families: ['workspace'],
    readsCore: true,
    bindSubject: workspaceSubject,
    authorize,
    validateInput: (value: unknown) => parseRead(schema, value),
    validateOutput: (value: unknown) => output.parse(value),
    handler: (ctx: StorageReadContext, { input }: Read<I>) =>
      catalogCall(() => {
        const catalog = readSupplyCatalogDocumentInTx(ctx.tx, {
          kind: 'workspace',
          workspaceId: input.workspaceId,
        });
        return project({ ...input, dataRoot: root(ctx), catalog }, ctx);
      }),
  } as const;
}

export interface SupplyWrite<I> extends Write<I> {
  actor: StoragePolicyActor;
}

/** The Workspace receipt locates the entry. Its Audit fact identifies the immutable version, even after a new default. */
function mutation<I extends Command>(
  op: Extract<SupplyPublicationOperation, `catalog.light-app-${string}`>,
  schema: z.ZodType<I>,
  id: (input: I) => string,
  prepare: (
    input: I & { dataRoot: string; catalog: ResourceCatalogDocument },
    sender: Sender,
    now: string
  ) => { catalog: ResourceCatalogDocument; digest?: string }
) {
  function admit(ctx: StorageReadContext, { input, sender, actor, caller }: SupplyWrite<I>) {
    return authorizeSupplyPublicationInTx(ctx, {
      operation: op,
      actor,
      sender,
      caller,
      requestId: input.requestId,
      key: supplyCatalogConfigKey({ kind: 'workspace', workspaceId: input.workspaceId }),
    });
  }
  function event(tx: StorageReadTx, input: I) {
    return tx.get<{ resource: string; revision: number }>(
      'SELECT resource,resource_revision AS revision FROM audit_events WHERE workspace_id=? AND request_id=? AND action=?',
      input.workspaceId,
      input.requestId,
      op
    );
  }
  return {
    kind: 'write',
    op,
    families: ['workspace'],
    readsCore: true,
    bindSubject: workspaceSubject,
    authorize: admit,
    beforeCommit: recheckSupplyPublication,
    validateInput: (value: unknown): SupplyWrite<I> => {
      const parsed = z.object({ actor: StoragePolicyActorSchema }).passthrough().safeParse(value);
      if (!parsed.success) throw new StorageOperationRefusalError('forbidden');
      const { actor, ...request } = parsed.data;
      return { ...parseWrite(schema, request), actor };
    },
    validateOutput: (value: unknown) => published.parse(value),
    receipt: {
      mode: 'required',
      commandName: op,
      keyFromInput: ({ input, sender }: Write<I>) => ({
        requestId: input.requestId,
        scope: { workspaceId: input.workspaceId },
        semanticInput: { input, execution: executionIdentity(sender) },
        responseKind: 'light_app_definition',
        responseId: id(input),
      }),
      authorizeReplay: admit,
      checkPriorEffectOnMiss: (tx: StorageReadTx, { input }: Write<I>) => {
        // The event proves the change. It keeps a digest of the result, not what was asked.
        if (event(tx, input)) return 'key-used';

        return 'never-happened';
      },
    },
    answer: {
      requested: (_ctx: StorageReadContext, { input }: Write<I>) => id(input),
      key: (result: z.output<typeof published>) => result.entryId,
      project: (tx: StorageReadTx, { input }: Write<I>) => {
        const row = event(tx, input);
        const prefix = `light-app-definition:${id(input)}`;
        if (
          !row ||
          row.revision !==
            reviewedSupplyHistoryInTx(
              tx,
              { kind: 'workspace', workspaceId: input.workspaceId },
              input.expectedReadSet
            ).ordinal +
              1 ||
          !(row.resource === prefix || row.resource.startsWith(`${prefix}:sha256:`))
        )
          throw new StorageOperationRefusalError('recovery_required');
        return {
          entryId: id(input),
          revision: row.revision,
          digest: row.resource.slice(prefix.length + 1) || null,
        };
      },
    },
    handler: (ctx: StorageWriteContext, { input, sender }: Write<I>) => {
      const dataRoot = root(ctx);
      assertLightAppRootWriteAdmitted(ctx.readTx, dataRoot, `${op}-root-authority`, 'handler');
      const { workspaceId, requestId } = input;
      const owner = { kind: 'workspace' as const, workspaceId };
      const reviewed = supplyReadSetInTx(ctx, owner);
      const current = catalogCall(() => readSupplyCatalogDocumentInTx(ctx.readTx, owner));
      const candidate = catalogCall(() =>
        prepare({ ...input, dataRoot, catalog: current }, sender, ctx.now)
      );
      const resource = `light-app-definition:${id(input)}${candidate.digest ? `:${candidate.digest}` : ''}`;
      const auditEvent = prepareAuditEvent({
        ...sender,
        workspaceId,
        requestId,
        category: 'command',
        action: op,
        resource,
        resourceRevision: current.revision + 1,
        outcome: 'succeeded',
        summary: 'Changed the Light App definition catalog.',
        now: new Date(ctx.now),
      });
      catalogCall(() =>
        publishSupplyCatalogDocumentInTx(ctx.tx, {
          owner,
          expectedReadSet: input.expectedReadSet,
          targetGeneration: reviewed.targetGeneration,
          resolvedDependencies: reviewed.dependencies,
          document: candidate.catalog,
          proposer: sender.actor,
          reason: op,
          decisionId: auditEvent.id,
          auditEventId: auditEvent.id,
          publishedAt: ctx.now,
          requestKey: `${op}:${requestId}`,
          inputHash: sha256CanonicalJson({ input, execution: executionIdentity(sender) }),
        })
      );
      appendAuditEvent(ctx.tx, auditEvent);
    },
  } as const;
}

export const definitionOperations = defineOwnerStorageOperations('Light Apps', {
  list: read(
    'catalog.light-app-list',
    z.strictObject(workspace),
    z.strictObject({
      revision,
      readSet: ConfigReadSetSchema,
      entries: z.array(LightAppDefinitionEntryRecordSchema),
    }),
    (input, ctx) => ({
      ...listWorkspaceLightAppDefinitions(input),
      readSet: supplyReadSetInTx(ctx, { kind: 'workspace', workspaceId: input.workspaceId }),
    })
  ),
  read: read(
    'catalog.light-app-read',
    z.strictObject(entry),
    z.strictObject({
      revision,
      readSet: ConfigReadSetSchema,
      entry: LightAppDefinitionEntryRecordSchema,
      versions: z.array(LightAppDefinitionVersionRecordSchema),
      pin: LightAppDefinitionPinRecordSchema.nullable(),
    }),
    (input, ctx) => ({
      ...readWorkspaceLightAppDefinition(input),
      readSet: supplyReadSetInTx(ctx, { kind: 'workspace', workspaceId: input.workspaceId }),
    })
  ),
  export: read(
    'catalog.light-app-export',
    z.strictObject(entry),
    DefinitionExportSchema,
    exportWorkspaceLightAppDefinition
  ),
  import: mutation(
    'catalog.light-app-import',
    z.strictObject({
      ...entry,
      ...command,
      displayName: z.string().min(1),
      definition: LightAppSchemaInputSchema,
      parentDigest: digest.nullable().optional(),
      selectDefault: z.boolean(),
    }),
    (input) => input.entryId,
    (input, sender, now) => {
      const { kind, id } = sender.actor;
      const producer = CatalogProducerSchema.safeParse({ kind, id });
      if (!producer.success) throw new StorageOperationRefusalError('forbidden');
      const { parentDigest, ...rest } = input;
      const { catalog, version } = prepareDefinitionImport({
        ...rest,
        ...(parentDigest === undefined ? {} : { parentDigest }),
        producer: producer.data,
        createdAt: now,
      });
      return { catalog, digest: version.digest };
    }
  ),
  history: mutation(
    'catalog.light-app-history-import',
    z.strictObject({
      ...workspace,
      ...command,
      entryId: ResourceCatalogIdSchema.optional(),
      export: DefinitionExportSchema,
    }),
    (input) => input.entryId ?? input.export.entry.id,
    ({ entryId, ...input }) =>
      prepareDefinitionHistory({ ...input, ...(entryId === undefined ? {} : { entryId }) })
  ),
  select: mutation(
    'catalog.light-app-select',
    z.strictObject({ ...entry, ...command, digest, expectedCurrentDigest: digest.nullable() }),
    (input) => input.entryId,
    (input) => ({ catalog: prepareDefinitionDefault(input), digest: input.digest })
  ),
  pin: mutation(
    'catalog.light-app-pin',
    z.strictObject({
      ...entry,
      ...command,
      digest: digest.nullable(),
      expectedPinDigest: digest.nullable(),
    }),
    (input) => input.entryId,
    (input) => ({
      catalog: prepareDefinitionPin(input),
      ...(input.digest ? { digest: input.digest } : {}),
    })
  ),
});
