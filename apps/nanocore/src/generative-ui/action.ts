import { PresentationIdSchema, RequestIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { LightAppRecordSchema } from '@openkit/protocol/retained';
import { z } from 'zod';
import { parseSchema, resolveCollection } from '../generative-kernel/app-model.js';
import { appWrite } from '../generative-kernel/app-operations.js';
import { getRecord, listRecords, writeRecords } from '../generative-kernel/records.js';
import {
  defineOwnerStorageOperations,
  StorageOperationRefusalError,
} from '../storage/core-write-operation-table.js';
import { readerFor, readPresentation } from './presentations.js';

const inputSchema = z.strictObject({
  workspaceId: WorkspaceIdSchema,
  requestId: RequestIdSchema,
  presentationId: PresentationIdSchema,
  name: z.string(),
  componentId: z.string(),
  surfaceId: z.string(),
  appId: z.uuid(),
  collection: z.string(),
  recordId: z.uuid(),
  schemaRevision: z.int().positive(),
  expectedRecordRevision: z.int().positive(),
  data: z.record(z.string(), z.union([z.string(), z.boolean()])),
});

/** The widget never chooses a new target. Re-read its immutable binding on the current Workspace view. */
export const actionWrites = defineOwnerStorageOperations('Light Apps', {
  update: appWrite(
    'generative-ui.action',
    { inputSchema, outputSchema: LightAppRecordSchema },
    {
      responseKind: 'light_app_record',
      id: (input) => input.recordId,
      key: (record) => record.id,
      checkBinding: (ctx, input, caller) => {
        if (!ctx.workspaceTx) throw new StorageOperationRefusalError('unavailable');
        const presentation = readPresentation(
          readerFor(ctx.workspaceTx, input.workspaceId, ctx.dataRoot),
          caller,
          input.presentationId
        );
        const { source } = presentation;
        const binding = presentation.actions.find(
          (a) => a.name === input.name && a.componentId === input.componentId
        );
        const surface = z
          .object({ createSurface: z.object({ surfaceId: z.string() }) })
          .parse(presentation.messages[0]);
        if (
          presentation.publication !== 'published' ||
          surface.createSurface.surfaceId !== input.surfaceId ||
          source.kind !== 'kernel-records' ||
          source.appId !== input.appId ||
          source.collectionId !== input.collection ||
          source.schemaRevision !== input.schemaRevision ||
          binding?.kind !== 'kernel-record-update' ||
          binding.recordId !== input.recordId
        )
          throw new StorageOperationRefusalError('forbidden');
      },
      apply: (ctx, app, input, sender, caller) => {
        if (!ctx.workspaceTx) throw new StorageOperationRefusalError('unavailable');
        const presentation = readPresentation(
          readerFor(ctx.workspaceTx, input.workspaceId, ctx.dataRoot),
          caller,
          input.presentationId
        );
        const { source } = presentation;
        if (source.kind !== 'kernel-records') throw new StorageOperationRefusalError('forbidden');
        const binding = presentation.actions.find(
          (a) => a.name === input.name && a.componentId === input.componentId
        );
        if (binding?.kind !== 'kernel-record-update')
          throw new StorageOperationRefusalError('forbidden');
        const fields = resolveCollection(parseSchema(app), source.collectionId)
          .fields.filter(
            (f) =>
              binding.writableFieldIds.includes(f.id) &&
              f.required &&
              (f.type === 'text' || f.type === 'bool')
          )
          .map((f) => f.name);
        const keys = Object.keys(input.data);
        if (!keys.length || keys.some((k) => !fields?.includes(k)))
          throw new StorageOperationRefusalError('validation_failed');
        const rows = listRecords(ctx.tx, app, { ...input, ...source.query });
        if (rows.items.length !== 1 || rows.items[0]?.id !== input.recordId)
          throw new StorageOperationRefusalError('conflict');
        writeRecords(ctx, app, input, sender.actor);
        return input.expectedRecordRevision + 1;
      },
      project: (tx, app, input) => getRecord(tx, app, input),
    }
  ),
});
