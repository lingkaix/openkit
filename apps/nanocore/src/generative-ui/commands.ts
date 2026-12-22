import type {
  GENERATIVE_UI_OPERATION_DEFINITIONS,
  GenerativeUiA2uiAction,
  OperationInput,
} from '@openkit/app-api-schemas';
import {
  GENERATIVE_UI_PROTOCOL_VERSION,
  type GenerativePresentation,
  type GenerativeUiAction,
  type GenerativeUiKernelRecordsSource,
  type LightAppAdmittedField,
} from '@openkit/protocol/retained';
import { z } from 'zod';
import {
  appSender,
  type createKernelOperations,
  validateKernelInput,
} from '../generative-kernel/commands.js';
import { KernelCommandError } from '../generative-kernel/errors.js';
import type { AdmittedOperationContext, FamilyImplementations } from '../operation-contract.js';
import { OperationError } from '../operation-error.js';
import { getCoreStorageClient } from '../storage/core-write-entry.js';
import { lightAppTarget, workspaceTarget } from '../storage/workspace-target.js';
import { actionWrites } from './action.js';
import {
  type AdmittedDeclaration,
  admitProducerMessages,
  assertExpandedSourceInstances,
  bindingPath,
} from './admit.js';
import { presentationReads, presentationWrites } from './presentations.js';

/** The content of a page as a client that can show it reads it. */
export const presentationResource = ({
  id,
  messages,
}: Pick<GenerativePresentation, 'id' | 'messages'>) => ({
  uri: `ui://openkit/generative/${id}`,
  mimeType: 'application/a2ui+json' as const,
  text: JSON.stringify(messages.slice(0, 2)),
});

/** Retained messages are historical. Only an explicit refresh or admitted action reads live records. */
export function createPresentationOperations(
  dataRoot: string,
  kernel: ReturnType<typeof createKernelOperations>
) {
  async function get(
    { workspaceId, presentationId }: OperationInput<'generative-ui.get'>,
    context: AdmittedOperationContext
  ) {
    const target = await workspaceTarget(dataRoot, workspaceId, { access: 'read' });
    await context.recheckAdmission?.();
    return getCoreStorageClient(dataRoot).read(
      target,
      presentationReads.ops.get,
      { workspaceId, presentationId, caller: context.caller },
      { signal: context.signal }
    );
  }
  async function observe(
    workspaceId: string,
    source: GenerativeUiKernelRecordsSource,
    admitted: AdmittedDeclaration,
    actions: GenerativeUiAction[],
    context: AdmittedOperationContext
  ) {
    const { appId, collectionId, schemaRevision, query } = source;
    const app = await kernel['kernel.apps.get']({ workspaceId, appId }, context);
    if (!app.schema || app.lifecycle !== 'active' || app.schemaRevision !== schemaRevision)
      throw new OperationError('schema_stale', 'The presentation source is not current.', 409);
    const collection = app.schema.collections.find((c) => c.id === collectionId);
    if (!collection) throw new OperationError('not_found', 'Source collection not found.', 404);
    validateKernelInput(() => assertWriteForm(admitted, actions, source, collection.fields));
    const { items } = await kernel['kernel.records.list'](
      { workspaceId, appId, collection: collectionId, schemaRevision, ...query },
      context
    );
    const update = actions.find((action) => action.kind === 'kernel-record-update');
    if (update && (items.length !== 1 || items[0]?.id !== update.recordId))
      throw new OperationError('conflict', 'The bound record is no longer in the source.', 409);
    const model = { records: items, schemaRevision };
    validateKernelInput(() => assertExpandedSourceInstances(admitted.components, model));
    return model;
  }
  function result(p: GenerativePresentation, surfaceId: string, value: unknown) {
    return {
      presentationId: p.id,
      observedAt: new Date().toISOString(),
      messages: [
        {
          version: GENERATIVE_UI_PROTOCOL_VERSION,
          updateDataModel: { surfaceId, path: '/', value },
        },
      ],
    };
  }
  function checked(
    p: GenerativePresentation,
    event: GenerativeUiA2uiAction,
    kind: GenerativeUiAction['kind']
  ) {
    if (p.publication !== 'published')
      throw new OperationError('not_found', 'Presentation not found.', 404);
    if (Buffer.byteLength(JSON.stringify(event)) > 64 * 1024)
      throw new OperationError('limit_exceeded', 'Action is too large.', 400);
    return validateKernelInput(() => requireAction(p, event, kind));
  }
  return {
    'generative-ui.get': get,
    'generative-ui.resource': async (input, context) =>
      presentationResource(await get(input, context)),
    'generative-ui.publish': async (input, context) => {
      const { workspaceId, source, actions } = input;
      const admitted = validateKernelInput(() => admitProducerMessages(input));
      const records =
        source.kind === 'kernel-records'
          ? (await observe(workspaceId, source, admitted, actions, context)).records
          : null;
      const target = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
      await context.recheckAdmission?.();
      return (
        await getCoreStorageClient(dataRoot).write(
          target,
          presentationWrites.ops.publish,
          { input, caller: context.caller, sender: appSender(context), records },
          { signal: context.signal }
        )
      ).value;
    },
    'generative-ui.refresh': async (input, context) => {
      const p = await get(input, context);
      checked(p, input, 'refresh');
      if (Object.keys(input.action.context ?? {}).length)
        throw new OperationError('validation_failed', 'Refresh expects an empty context.', 400);
      if (p.source.kind === 'item')
        return {
          presentationId: p.id,
          observedAt: new Date().toISOString(),
          messages: p.messages.slice(2),
        };
      const admitted = validateKernelInput(() =>
        admitProducerMessages({ ...p, messages: p.messages.slice(0, 2) })
      );
      return result(
        p,
        input.action.surfaceId,
        await observe(p.workspaceId, p.source, admitted, p.actions, context)
      );
    },
    'generative-ui.action': async (input, context) => {
      const p = await get(input, context);
      const binding = checked(p, input, 'kernel-record-update');
      const fields = z
        .strictObject({
          expectedRecordRevision: z.int().positive(),
          values: z.record(z.string(), z.union([z.string(), z.boolean()])),
        })
        .safeParse(input.action.context);
      if (
        !fields.success ||
        p.source.kind !== 'kernel-records' ||
        binding.kind !== 'kernel-record-update'
      )
        throw new OperationError('validation_failed', 'Invalid action values.', 400);
      const { appId, collectionId, schemaRevision } = p.source;
      const { workspaceId, requestId, action, presentationId } = input;
      const workspace = await workspaceTarget(dataRoot, workspaceId, { access: 'write' });
      await context.recheckAdmission?.();
      const { value: record } = await getCoreStorageClient(dataRoot).write(
        lightAppTarget(dataRoot, workspace, appId),
        actionWrites.ops.update,
        {
          caller: context.caller,
          sender: appSender(context),
          input: {
            workspaceId,
            requestId,
            appId,
            collection: collectionId,
            schemaRevision,
            recordId: binding.recordId,
            presentationId,
            name: action.name,
            surfaceId: action.surfaceId,
            componentId: action.sourceComponentId,
            data: fields.data.values,
            expectedRecordRevision: fields.data.expectedRecordRevision,
          },
        },
        { signal: context.signal }
      );
      try {
        const admitted = admitProducerMessages({ ...p, messages: p.messages.slice(0, 2) });
        return {
          ...result(
            p,
            action.surfaceId,
            await observe(workspaceId, p.source, admitted, p.actions, context)
          ),
          record,
        };
      } catch {
        return {
          ...result(p, action.surfaceId, {
            records: [record],
            schemaRevision: record.schemaRevision,
          }),
          record,
          refreshUnavailable: true,
        };
      }
    },
  } satisfies FamilyImplementations<typeof GENERATIVE_UI_OPERATION_DEFINITIONS>;
}

function assertWriteForm(
  admitted: AdmittedDeclaration,
  actions: readonly GenerativeUiAction[],
  source: GenerativeUiKernelRecordsSource,
  fields: readonly LightAppAdmittedField[]
): void {
  const write = actions.find((candidate) => candidate.kind === 'kernel-record-update');
  if (!write || write.kind !== 'kernel-record-update') {
    return;
  }
  const writable = write.writableFieldIds.map((fieldId) => {
    const field = fields.find((candidate) => candidate.id === fieldId);
    if (!field || !field.required || (field.type !== 'text' && field.type !== 'bool')) {
      throw new KernelCommandError(
        'validation_failed',
        'Writable fields must be required text or bool fields.'
      );
    }
    return field;
  });
  const fieldNames = writable.map((field) => field.name);
  const queryFields = (source.query.fields ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (queryFields.join(',') !== fieldNames.join(',')) {
    throw new KernelCommandError(
      'validation_failed',
      'query.fields must equal the bound writable field names.'
    );
  }
  for (const field of writable) {
    const expectedType = field.type === 'text' ? 'TextField' : 'CheckBox';
    const expectedPath = `/records/0/data/${field.name}`;
    const controls = [...admitted.components.values()].filter((component) => {
      const value = component.props.value;
      return component.type === expectedType && bindingPath(value) === expectedPath;
    });
    if (controls.length !== 1) {
      throw new KernelCommandError(
        'validation_failed',
        `Field ${field.name} must have exactly one ${expectedType} bound to ${expectedPath}.`
      );
    }
  }
}

function requireAction(
  presentation: GenerativePresentation,
  event: GenerativeUiA2uiAction,
  expectedKind: GenerativeUiAction['kind']
): GenerativeUiAction {
  const acceptedCreate = presentation.messages[0] as { createSurface?: { surfaceId?: string } };
  const surfaceId = acceptedCreate.createSurface?.surfaceId;
  if (event.action.surfaceId !== surfaceId) {
    throw new KernelCommandError(
      'validation_failed',
      'Action surface id does not match the presentation.'
    );
  }
  const action = presentation.actions.find((candidate) => candidate.name === event.action.name);
  if (!action || action.componentId !== event.action.sourceComponentId) {
    throw new KernelCommandError('validation_failed', 'Action is not bound on this presentation.');
  }
  if (action.kind !== expectedKind) {
    throw new KernelCommandError('validation_failed', `Expected a ${expectedKind} binding.`);
  }
  return action;
}
