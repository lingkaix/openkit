import {
  ACTION_OPERATION_DEFINITIONS,
  type OperationInput,
  type OperationOutput,
} from '@openkit/app-api-schemas';
import type { ActionField } from '@openkit/config-schema/action-declaration';
import {
  LIGHT_APP_CAPABILITIES,
  LightAppNumberFieldOptionsSchema,
  LightAppSelectFieldOptionsSchema,
  LightAppTextFieldOptionsSchema,
} from '@openkit/protocol/retained';
import { actionDiscovery } from './administration/server-mcp-operations.js';
import { type LightAppAction, lightAppsPort } from './generative-kernel/commands.js';
import type { OperationInvocationDependencies } from './operation-composition.js';
import type { AdmittedOperationContext, FamilyImplementations } from './operation-contract.js';
import { OperationError } from './operation-error.js';

type Description = OperationOutput<'action.describe'>;

function concealed(): never {
  throw new OperationError('not_found', 'Action not found.', 404);
}

function describeField(field: LightAppAction['fields'][number]): ActionField | null {
  const { dataClass, options } = field;
  if (dataClass !== 'workspace' && dataClass !== 'public') return null;
  switch (field.type) {
    case 'bool':
      return { type: 'boolean', dataClass };
    case 'text': {
      const limits = LightAppTextFieldOptionsSchema.parse(options ?? {});
      return {
        type: 'string',
        dataClass,
        maxLength: limits.max ?? LIGHT_APP_CAPABILITIES.maxTextBytes,
      };
    }
    case 'number': {
      const { onlyInt, min, max } = LightAppNumberFieldOptionsSchema.parse(options ?? {});
      const bound = onlyInt ? Number.MAX_SAFE_INTEGER : Number.MAX_VALUE;
      const minimum = onlyInt ? Math.ceil(Math.max(min ?? -bound, -bound)) : (min ?? -bound);
      const maximum = onlyInt ? Math.floor(Math.min(max ?? bound, bound)) : (max ?? bound);
      return minimum > maximum
        ? null
        : { type: onlyInt ? 'integer' : 'number', dataClass, minimum, maximum };
    }
    case 'select': {
      const { values } = LightAppSelectFieldOptionsSchema.parse(options);
      return {
        type: 'string',
        dataClass,
        maxLength: Math.max(...values.map((value) => Buffer.byteLength(value, 'utf8'))),
        enum: values,
      };
    }
    case 'date':
      return { type: 'string', dataClass, maxLength: 24 };
    case 'relation':
      return { type: 'string', dataClass, maxLength: 36 };
  }
}

/** Unrepresentable exports stay private. Never drop a field to make a declaration fit. */
function describeApp(action: LightAppAction): Description | null {
  const properties: Record<string, ActionField> = Object.create(null);
  const required: string[] = [];
  for (const field of action.fields) {
    const projected = describeField(field);
    if (!projected) return null;
    properties[field.name] = projected;
    if (field.required) required.push(field.name);
  }
  const parsed = ACTION_OPERATION_DEFINITIONS['action.describe'].outputSchema.safeParse({
    key: { origin: 'app', appId: action.appId, actionId: action.id },
    version: action.definitionVersion,
    bindingRevision: action.schemaRevision,
    purpose: action.purpose,
    effect: action.effect,
    inputSummary: Object.keys(properties),
    input: { type: 'object', properties, required },
    output: {
      type: 'object',
      properties: { id: { type: 'string', dataClass: 'workspace', maxLength: 36 } },
      required: ['id'],
    },
  });
  return parsed.success ? parsed.data : null;
}

/** Discovery and exact description share a projection. Neither grants execution. */
export function createActionOperations(
  dependencies: OperationInvocationDependencies
): FamilyImplementations<typeof ACTION_OPERATION_DEFINITIONS> {
  const { discoverConnectorAction, store } = dependencies;

  async function* current(
    workspaceId: string,
    context: AdmittedOperationContext,
    pin?: OperationInput<'action.describe'>
  ): AsyncGenerator<Iterable<Description>> {
    if (context.scope.kind !== 'workspace' || context.scope.workspaceId !== workspaceId) return;
    const dataRoot = store?.getDataRoot();
    if (!dataRoot)
      throw new OperationError('storage_unavailable', 'Action storage is unavailable.', 503);
    if (discoverConnectorAction && pin?.key.origin !== 'app') {
      yield actionDiscovery.connectors(
        dataRoot,
        workspaceId,
        (descriptor) => {
          if (
            context.kind === 'worker' &&
            !context.connectors?.some(
              (selection) =>
                selection.scope === descriptor.key.scope.kind &&
                selection.entryId === descriptor.key.entryId &&
                selection.version === descriptor.version &&
                selection.bindingRevision === descriptor.bindingRevision
            )
          )
            return false;
          return discoverConnectorAction(descriptor, context);
        },
        pin
      );
    }
    if (pin && pin.key.origin !== 'app') return;
    const access = { dataRoot, workspaceId, recheckAdmission: context.recheckAdmission };
    const requested = pin?.key.origin === 'app' ? pin.key.appId : undefined;
    for await (const actions of lightAppsPort.currentLightAppActions(access, requested)) {
      const entries: Description[] = [];
      for (const action of actions) {
        if (
          pin &&
          (pin.key.actionId !== action.id ||
            pin.version !== action.definitionVersion ||
            pin.bindingRevision !== action.schemaRevision)
        )
          continue;
        const detail = describeApp(action);
        if (detail) entries.push(detail);
      }
      yield entries;
    }
  }

  return {
    'action.search': async ({ workspaceId, query, limit }, context) => {
      const term = query.trim().toLowerCase();
      const items: OperationOutput<'action.search'>['items'] = [];
      for await (const batch of current(workspaceId, context)) {
        const visible = actionDiscovery.operationView(
          batch,
          (entry) =>
            entry.origin !== 'core' &&
            [entry.descriptor.key.actionId, entry.descriptor.purpose].some((text) =>
              text.toLowerCase().includes(term)
            ),
          false
        );
        for (const entry of visible) {
          if (entry.origin === 'core') continue;
          const { input: _input, output: _output, ...summary } = entry.descriptor;
          items.push(summary);
          if (items.length === limit) return { items };
        }
      }
      return { items };
    },
    'action.describe': async (pin, context) => {
      for await (const batch of current(pin.workspaceId, context, pin)) {
        for (const detail of batch) return detail;
      }
      return concealed();
    },
    'action.read': concealed,
    'action.call': concealed,
  };
}
