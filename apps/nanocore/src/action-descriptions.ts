import { ACTION_OPERATION_DEFINITIONS, type OperationOutput } from '@openkit/app-api-schemas';
import type { ActionField } from '@openkit/config-schema/action-declaration';
import {
  LIGHT_APP_CAPABILITIES,
  LightAppNumberFieldOptionsSchema,
  LightAppSelectFieldOptionsSchema,
  LightAppTextFieldOptionsSchema,
} from '@openkit/protocol/retained';
import type { LightAppAction } from './generative-kernel/commands.js';

export type ActionDescription = OperationOutput<'action.describe'>;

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
export function describeAction(action: LightAppAction): ActionDescription | null {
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
