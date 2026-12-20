import { z } from 'zod';
import {
  CollectionIdSchema,
  FieldIdSchema,
  ItemIdSchema,
  PresentationIdSchema,
  RequestIdSchema,
  ThreadIdSchema,
  TurnIdSchema,
  WorkspaceIdSchema,
} from '../common/ids.js';
import {
  parseReferenceScope,
  parseReferenceUri,
  ReferenceUriSchema,
} from '../common/object-reference.js';
import { TimestampSchema } from '../common/timestamps.js';
import { ActorRefSchema } from './actor.js';

/** Current Light App kernel format supported by this release. */
export const LIGHT_APP_KERNEL_FORMAT_VERSION = 1;

/** Reserved record metadata names that callers cannot declare as fields. */
export const LIGHT_APP_RESERVED_FIELD_NAMES = ['id', 'created', 'updated', 'revision'] as const;

/** Initial Kernel scalar field types. */
export const LightAppFieldTypeSchema = z.enum([
  'text',
  'number',
  'bool',
  'date',
  'select',
  'relation',
]);

/** Fixed Kernel admission limits and descriptive operation vocabulary; these grant no authority. */
export const LIGHT_APP_CAPABILITIES = {
  fieldTypes: ['text', 'number', 'bool', 'date', 'select', 'relation'] as Array<
    z.infer<typeof LightAppFieldTypeSchema>
  >,
  filterOperators: ['=', '!=', '>', '>=', '<', '<=', '&&', '||'] as Array<
    '=' | '!=' | '>' | '>=' | '<' | '<=' | '&&' | '||'
  >,
  operations: [
    'kernel.apps.list',
    'kernel.apps.create',
    'kernel.apps.get',
    'kernel.schema.update',
    'kernel.apps.retire',
    'kernel.records.list',
    'kernel.records.get',
    'kernel.records.create',
    'kernel.records.update',
    'kernel.records.batch',
    'kernel.apps.instantiate',
    'kernel.schema.activate',
    'kernel.snapshots.list',
    'kernel.snapshots.rollback',
    'kernel.format.upgrade',
  ] as string[],
  maxAppDirectories: 128,
  maxSchemaBytes: 262144,
  maxCollections: 16,
  maxFields: 64,
  maxIndexes: 8,
  maxIndexFields: 4,
  maxRecords: 10000,
  maxDataObjectBytes: 16384,
  maxTextBytes: 4096,
  maxMutationRequestBytes: 1048576,
  maxReadResponseBytes: 2097152,
  maxBatchEntries: 50,
  maxFilterBytes: 2048,
  maxPredicates: 32,
  maxGroupingDepth: 4,
  maxPerPage: 100,
  maxOffset: 10000,
  maxSortFields: 3,
  maxSelectValues: 100,
  maxNameLength: 63,
} as const;

/** User-authored Light App collection and field names. */
export const LightAppNameSchema = z
  .string()
  .max(LIGHT_APP_CAPABILITIES.maxNameLength)
  .regex(/^[a-z][a-z0-9_]*$/, 'Name must match [a-z][a-z0-9_]{0,62}.');

const unknownRecordSchema = z.record(z.string(), z.unknown());

/** Text field options. */
export const LightAppTextFieldOptionsSchema = z
  .object({
    max: z.number().int().min(1).max(LIGHT_APP_CAPABILITIES.maxTextBytes).optional(),
  })
  .strict();

/** Number field options. */
export const LightAppNumberFieldOptionsSchema = z
  .object({
    onlyInt: z.boolean().optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .strict();

/** Select field options. */
export const LightAppSelectFieldOptionsSchema = z
  .object({
    values: z.array(z.string().min(1)).min(1).max(LIGHT_APP_CAPABILITIES.maxSelectValues),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.values).size !== value.values.length) {
      context.addIssue({
        code: 'custom',
        message: 'Select values must be distinct.',
        path: ['values'],
      });
    }
  });

/** Relation field options. Collection selectors resolve to stable IDs on admission. */
export const LightAppRelationFieldOptionsSchema = z
  .object({
    collection: z.string().min(1),
  })
  .strict();

/** One authored Light App field. */
export const LightAppFieldInputSchema = z
  .object({
    id: FieldIdSchema.optional(),
    name: LightAppNameSchema,
    type: LightAppFieldTypeSchema,
    required: z.boolean(),
    description: z.string(),
    unit: z.string().min(1).optional(),
    namespace: z.string().min(1).optional(),
    options: unknownRecordSchema.optional(),
  })
  .strict()
  .superRefine((field, context) => {
    if ((LIGHT_APP_RESERVED_FIELD_NAMES as readonly string[]).includes(field.name)) {
      context.addIssue({
        code: 'custom',
        message: `Field name ${field.name} is reserved.`,
        path: ['name'],
      });
    }
    switch (field.type) {
      case 'text': {
        const parsed = LightAppTextFieldOptionsSchema.safeParse(field.options ?? {});
        if (!parsed.success) {
          context.addIssue({
            code: 'custom',
            message: 'Invalid text field options.',
            path: ['options'],
          });
        }
        break;
      }
      case 'number': {
        const parsed = LightAppNumberFieldOptionsSchema.safeParse(field.options ?? {});
        if (!parsed.success) {
          context.addIssue({
            code: 'custom',
            message: 'Invalid number field options.',
            path: ['options'],
          });
        }
        break;
      }
      case 'bool':
      case 'date':
        if (field.options !== undefined) {
          context.addIssue({
            code: 'custom',
            message: `${field.type} fields do not accept options.`,
            path: ['options'],
          });
        }
        break;
      case 'select': {
        const parsed = LightAppSelectFieldOptionsSchema.safeParse(field.options);
        if (!parsed.success) {
          context.addIssue({
            code: 'custom',
            message: 'Select fields require distinct nonempty values.',
            path: ['options'],
          });
        }
        break;
      }
      case 'relation': {
        const parsed = LightAppRelationFieldOptionsSchema.safeParse(field.options);
        if (!parsed.success) {
          context.addIssue({
            code: 'custom',
            message: 'Relation fields require a collection selector.',
            path: ['options'],
          });
        }
        break;
      }
      default:
        break;
    }
  });

/** One authored index over current names or stable field IDs. */
export const LightAppIndexInputSchema = z
  .object({
    fields: z.array(z.string().min(1)).min(1).max(LIGHT_APP_CAPABILITIES.maxIndexFields),
    unique: z.boolean(),
  })
  .strict();

/** One authored base collection. */
export const LightAppCollectionInputSchema = z
  .object({
    id: CollectionIdSchema.optional(),
    name: LightAppNameSchema,
    type: z.literal('base'),
    description: z.string(),
    fields: z.array(LightAppFieldInputSchema).min(1).max(LIGHT_APP_CAPABILITIES.maxFields),
    indexes: z.array(LightAppIndexInputSchema).max(LIGHT_APP_CAPABILITIES.maxIndexes),
  })
  .strict()
  .superRefine((collection, context) => {
    const names = collection.fields.map((field) => field.name);
    if (new Set(names).size !== names.length) {
      context.addIssue({
        code: 'custom',
        message: 'Collection field names must be unique.',
        path: ['fields'],
      });
    }
    const ids = collection.fields
      .map((field) => field.id)
      .filter((id): id is string => Boolean(id));
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: 'custom',
        message: 'Collection field IDs must be unique.',
        path: ['fields'],
      });
    }
  });

/** Exact pinned Knowledge or Skill target; validation preserves text and grants no access. */
export const LightAppMeaningReferenceSchema = ReferenceUriSchema.refine(
  (uri) => {
    const parsed = parseReferenceUri(uri);
    if (!parsed?.contentDigest) return false;
    const family = parseReferenceScope(parsed.reference.scopeId)?.family;
    return family === 'page' || family === 'raw' || family === 'skill';
  },
  { message: 'Light App references require exact pinned Knowledge or Skill targets.' }
);

const actionLabel = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,62}$/);
const exportField = z.strictObject({
  field: z.union([LightAppNameSchema, FieldIdSchema]),
  dataClass: actionLabel,
});
const actionExport = z.strictObject({
  id: LightAppNameSchema,
  purpose: z.string().min(1).regex(/\S/),
  objectType: actionLabel,
  command: z.literal('kernel.records.create'),
  collection: z.union([LightAppNameSchema, CollectionIdSchema]),
  fields: z.array(exportField).min(1).max(LIGHT_APP_CAPABILITIES.maxFields),
});
const admittedExport = actionExport.extend({
  collection: CollectionIdSchema,
  fields: z
    .array(exportField.extend({ field: FieldIdSchema }))
    .min(1)
    .max(LIGHT_APP_CAPABILITIES.maxFields),
});

/** File-authored Light App schema proposal. */
export const LightAppSchemaInputSchema = z
  .object({
    format: z.literal('openkit.light-app'),
    schemaVersion: z.literal(1),
    title: z.string().min(1),
    purpose: z.string(),
    /** Exact reusable meaning targets; omission is normalized only by definition admission. */
    references: z.array(LightAppMeaningReferenceSchema).optional(),
    exports: z.array(actionExport).optional(),
    collections: z
      .array(LightAppCollectionInputSchema)
      .min(1)
      .max(LIGHT_APP_CAPABILITIES.maxCollections),
  })
  .strict()
  .superRefine((schema, context) => {
    const names = schema.collections.map((collection) => collection.name);
    if (new Set(names).size !== names.length) {
      context.addIssue({
        code: 'custom',
        message: 'Collection names must be unique.',
        path: ['collections'],
      });
    }
    const ids = schema.collections
      .map((collection) => collection.id)
      .filter((id): id is string => Boolean(id));
    if (new Set(ids).size !== ids.length) {
      context.addIssue({
        code: 'custom',
        message: 'Collection IDs must be unique.',
        path: ['collections'],
      });
    }
  });

/** Admitted field with Core-assigned identity and resolved relation targets. */
export const LightAppAdmittedFieldSchema = z
  .object({
    id: FieldIdSchema,
    name: LightAppNameSchema,
    type: LightAppFieldTypeSchema,
    required: z.boolean(),
    description: z.string(),
    unit: z.string().min(1).optional(),
    namespace: z.string().min(1).optional(),
    options: unknownRecordSchema.optional(),
  })
  .strict();

/** Admitted collection with Core-assigned identity. */
export const LightAppAdmittedCollectionSchema = z
  .object({
    id: CollectionIdSchema,
    name: LightAppNameSchema,
    type: z.literal('base'),
    description: z.string(),
    fields: z.array(LightAppAdmittedFieldSchema).min(1).max(LIGHT_APP_CAPABILITIES.maxFields),
    indexes: z.array(
      z
        .object({
          fields: z.array(FieldIdSchema).min(1).max(LIGHT_APP_CAPABILITIES.maxIndexFields),
          unique: z.boolean(),
        })
        .strict()
    ),
  })
  .strict();

function checkExports(
  schema: {
    collections: z.infer<typeof LightAppAdmittedCollectionSchema>[];
    exports?: z.infer<typeof admittedExport>[] | undefined;
  },
  context: z.RefinementCtx
): void {
  const ids = new Set<string>();
  for (const [index, action] of (schema.exports ?? []).entries()) {
    const collections = schema.collections.filter((item) => item.id === action.collection);
    const fields = collections[0]?.fields ?? [];
    const selected = new Set(action.fields.map(({ field }) => field));
    if (
      ids.has(action.id) ||
      collections.length !== 1 ||
      selected.size !== action.fields.length ||
      action.fields.some(({ field }) => fields.filter((item) => item.id === field).length !== 1) ||
      fields.some((field) => field.required && !selected.has(field.id))
    ) {
      context.addIssue({
        code: 'custom',
        message:
          'An export requires a unique ID, distinct collection fields and all required fields.',
        path: ['exports', index],
      });
    }
    ids.add(action.id);
  }
}

/** Immutable catalog content has no instance identity and accepts only resolved selectors. */
export const LightAppAdmittedDefinitionSchema = LightAppSchemaInputSchema.safeExtend({
  references: z.array(LightAppMeaningReferenceSchema),
  exports: z.array(admittedExport).optional(),
  collections: z
    .array(LightAppAdmittedCollectionSchema)
    .min(1)
    .max(LIGHT_APP_CAPABILITIES.maxCollections),
}).superRefine(checkExports);

/** Immutable admitted schema document retained as definition bytes. */
export const LightAppAdmittedSchemaSchema = z
  .object({
    format: z.literal('openkit.light-app'),
    schemaVersion: z.literal(1),
    appId: z.string().uuid(),
    schemaRevision: z.number().int().positive(),
    title: z.string().min(1),
    purpose: z.string(),
    references: LightAppAdmittedDefinitionSchema.shape.references,
    exports: LightAppAdmittedDefinitionSchema.shape.exports,
    collections: LightAppAdmittedDefinitionSchema.shape.collections,
  })
  .strict()
  .superRefine(checkExports);

/** Discoverable Kernel type, operator, operation and fixed limit vocabulary. */
export const LightAppCapabilitiesSchema = z
  .object({
    fieldTypes: z.array(LightAppFieldTypeSchema),
    filterOperators: z.array(z.enum(['=', '!=', '>', '>=', '<', '<=', '&&', '||'])),
    operations: z.array(z.string().min(1)),
    maxAppDirectories: z.literal(LIGHT_APP_CAPABILITIES.maxAppDirectories),
    maxSchemaBytes: z.literal(LIGHT_APP_CAPABILITIES.maxSchemaBytes),
    maxCollections: z.literal(LIGHT_APP_CAPABILITIES.maxCollections),
    maxFields: z.literal(LIGHT_APP_CAPABILITIES.maxFields),
    maxIndexes: z.literal(LIGHT_APP_CAPABILITIES.maxIndexes),
    maxIndexFields: z.literal(LIGHT_APP_CAPABILITIES.maxIndexFields),
    maxRecords: z.literal(LIGHT_APP_CAPABILITIES.maxRecords),
    maxDataObjectBytes: z.literal(LIGHT_APP_CAPABILITIES.maxDataObjectBytes),
    maxTextBytes: z.literal(LIGHT_APP_CAPABILITIES.maxTextBytes),
    maxMutationRequestBytes: z.literal(LIGHT_APP_CAPABILITIES.maxMutationRequestBytes),
    maxReadResponseBytes: z.literal(LIGHT_APP_CAPABILITIES.maxReadResponseBytes),
    maxBatchEntries: z.literal(LIGHT_APP_CAPABILITIES.maxBatchEntries),
    maxFilterBytes: z.literal(LIGHT_APP_CAPABILITIES.maxFilterBytes),
    maxPredicates: z.literal(LIGHT_APP_CAPABILITIES.maxPredicates),
    maxGroupingDepth: z.literal(LIGHT_APP_CAPABILITIES.maxGroupingDepth),
    maxPerPage: z.literal(LIGHT_APP_CAPABILITIES.maxPerPage),
    maxOffset: z.literal(LIGHT_APP_CAPABILITIES.maxOffset),
    maxSortFields: z.literal(LIGHT_APP_CAPABILITIES.maxSortFields),
    maxSelectValues: z.literal(LIGHT_APP_CAPABILITIES.maxSelectValues),
    maxNameLength: z.literal(LIGHT_APP_CAPABILITIES.maxNameLength),
  })
  .strict();

/** Catalog lifecycle projected from app authority. */
export const LightAppLifecycleSchema = z.enum(['active', 'retired', 'unavailable']);

/** Exact Resource Catalog definition selected explicitly for this app. */
export const LightAppDefinitionSourceSchema = z
  .object({
    entryId: z.string().min(1),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

/** One Light App catalog row; null authority facts are unknown, never inferred. */
export const LightAppCatalogItemSchema = z
  .object({
    appId: z.string().uuid(),
    title: z.string().min(1),
    purpose: z.string(),
    appRevision: z.number().int().positive().nullable(),
    schemaRevision: z.number().int().positive().nullable(),
    schemaDigest: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable(),
    kernelFormatVersion: z.number().int().positive().nullable(),
    definitionVersion: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable(),
    definitionSource: LightAppDefinitionSourceSchema.nullable(),
    lifecycle: LightAppLifecycleSchema,
  })
  .strict();

/** Current exact-reference read; unavailable targets expose no content or private metadata. */
export const LightAppMeaningResolutionSchema = z.discriminatedUnion('status', [
  z
    .object({
      reference: LightAppMeaningReferenceSchema,
      status: z.literal('available'),
      content: z.string(),
    })
    .strict(),
  z
    .object({ reference: LightAppMeaningReferenceSchema, status: z.literal('unavailable') })
    .strict(),
]);

/** App get result with admitted schema, capabilities and optional current meaning reads. */
export const GetLightAppResponseSchema = LightAppCatalogItemSchema.extend({
  schema: LightAppAdmittedSchemaSchema.nullable(),
  capabilities: LightAppCapabilitiesSchema,
  meaning: z.array(LightAppMeaningResolutionSchema).optional(),
}).strict();

/** Successful app mutation with known current revision and digest facts. */
export const CreateLightAppResponseSchema = GetLightAppResponseSchema.extend({
  appRevision: LightAppCatalogItemSchema.shape.appRevision.unwrap(),
  schemaRevision: LightAppCatalogItemSchema.shape.schemaRevision.unwrap(),
  schemaDigest: LightAppCatalogItemSchema.shape.schemaDigest.unwrap(),
}).strict();

/** Canonical RFC3339 millisecond UTC timestamp used by date fields. */
export const LightAppDateValueSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

/** JSON value admitted for one Kernel field. */
export const LightAppFieldValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** Public Kernel record wire shape. */
export const LightAppRecordSchema = z
  .object({
    id: z.string().uuid(),
    collectionId: CollectionIdSchema,
    collectionName: LightAppNameSchema,
    revision: z.number().int().positive(),
    schemaRevision: z.number().int().positive(),
    created: TimestampSchema,
    updated: TimestampSchema,
    data: z.record(z.string(), LightAppFieldValueSchema),
  })
  .strict();

/** Update-record body. */
export const UpdateLightAppRecordRequestSchema = z
  .object({
    schemaRevision: z.number().int().positive(),
    expectedRecordRevision: z.number().int().positive(),
    data: z.record(z.string(), LightAppFieldValueSchema),
  })
  .strict();

/** One virtual PocketBase-style batch entry. */
export const LightAppBatchRequestEntrySchema = z
  .object({
    method: z.enum(['POST', 'PATCH']),
    url: z.string().min(1),
    body: z.unknown(),
  })
  .strict();

/** Bounded atomic batch body. */
export const LightAppBatchRequestSchema = z
  .object({
    schemaRevision: z.number().int().positive(),
    requests: z
      .array(LightAppBatchRequestEntrySchema)
      .min(1)
      .max(LIGHT_APP_CAPABILITIES.maxBatchEntries),
  })
  .strict();

/** Batch result: current app metadata plus ordered current records. */
export const LightAppBatchResponseSchema = z
  .object({
    app: LightAppCatalogItemSchema.extend({
      appRevision: CreateLightAppResponseSchema.shape.appRevision,
      schemaRevision: CreateLightAppResponseSchema.shape.schemaRevision,
      schemaDigest: CreateLightAppResponseSchema.shape.schemaDigest,
    }).strict(),
    items: z.array(LightAppRecordSchema),
  })
  .strict();

/** Native OpenKit A2UI catalog identity. */
export const GENERATIVE_UI_NATIVE_CATALOG_ID = 'urn:openkit:a2ui:catalog:native:v1' as const;

/** A2UI protocol version retained by the initial native contract. */
export const GENERATIVE_UI_PROTOCOL_VERSION = 'v0.9' as const;

/** Kernel list query retained with one kernel-records source. */
export const GenerativeUiKernelQuerySchema = z
  .object({
    page: z.number().int().positive().max(100).optional(),
    perPage: z.number().int().positive().max(100).optional(),
    filter: z.string().max(2048).optional(),
    sort: z.string().max(256).optional(),
    fields: z.string().max(2048).optional(),
  })
  .strict();

/** Source bound to one Kernel collection query. */
export const GenerativeUiKernelRecordsSourceSchema = z
  .object({
    kind: z.literal('kernel-records'),
    appId: z.string().uuid(),
    collectionId: CollectionIdSchema,
    schemaRevision: z.number().int().positive(),
    query: GenerativeUiKernelQuerySchema,
  })
  .strict();

/** Source bound to exact retained text from a completed assistant-message or tool-call Item. */
export const GenerativeUiItemSourceSchema = z
  .object({
    kind: z.literal('item'),
    itemId: ItemIdSchema,
    contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

/** Closed initial source bindings. */
export const GenerativeUiSourceSchema = z.discriminatedUnion('kind', [
  GenerativeUiKernelRecordsSourceSchema,
  GenerativeUiItemSourceSchema,
]);

/** Explicit refresh action with no extra fields. */
export const GenerativeUiRefreshActionSchema = z
  .object({
    name: z.string().min(1).max(64),
    componentId: z.string().min(1).max(128),
    kind: z.literal('refresh'),
  })
  .strict();

/** Exact-record Kernel update action. */
export const GenerativeUiKernelRecordUpdateActionSchema = z
  .object({
    name: z.string().min(1).max(64),
    componentId: z.string().min(1).max(128),
    kind: z.literal('kernel-record-update'),
    recordId: z.string().uuid(),
    writableFieldIds: z.array(FieldIdSchema).min(1).max(16),
  })
  .strict();

/** Closed initial action bindings. */
export const GenerativeUiActionSchema = z.discriminatedUnion('kind', [
  GenerativeUiRefreshActionSchema,
  GenerativeUiKernelRecordUpdateActionSchema,
]);

/** Derived Item publication condition. */
export const GenerativePresentationPublicationSchema = z.enum([
  'published',
  'unpublished',
  'inconsistent',
]);

/** Immutable retained presentation. */
export const GenerativePresentationSchema = z
  .object({
    id: PresentationIdSchema,
    workspaceId: WorkspaceIdSchema,
    threadId: ThreadIdSchema,
    turnId: TurnIdSchema,
    itemId: ItemIdSchema,
    createdAt: TimestampSchema,
    actor: ActorRefSchema,
    requestId: RequestIdSchema.nullable(),
    originRequestId: RequestIdSchema.nullable(),
    semanticInputHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    title: z.string().min(1),
    fallbackText: z.string().min(1),
    protocolVersion: z.literal(GENERATIVE_UI_PROTOCOL_VERSION),
    catalogId: z.literal(GENERATIVE_UI_NATIVE_CATALOG_ID),
    messages: z.array(z.unknown()).min(3).max(3),
    contentDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    source: GenerativeUiSourceSchema,
    actions: z.array(GenerativeUiActionSchema).max(8),
    observedAt: TimestampSchema,
    publication: GenerativePresentationPublicationSchema,
  })
  .strict();

/** Explicit source selection retained separately from admitted app identity. */
export type LightAppDefinitionSource = z.infer<typeof LightAppDefinitionSourceSchema>;
/** Request-local meaning projection; it is never part of an admitted definition. */
export type LightAppMeaningResolution = z.infer<typeof LightAppMeaningResolutionSchema>;
/** File-authored Light App schema proposal. */
export type LightAppSchemaInput = z.infer<typeof LightAppSchemaInputSchema>;
/** Immutable admitted schema document. */
export type LightAppAdmittedSchema = z.infer<typeof LightAppAdmittedSchemaSchema>;
/** One admitted collection. */
export type LightAppAdmittedCollection = z.infer<typeof LightAppAdmittedCollectionSchema>;
/** One admitted field. */
export type LightAppAdmittedField = z.infer<typeof LightAppAdmittedFieldSchema>;
/** One Light App catalog row. */
export type LightAppCatalogItem = z.infer<typeof LightAppCatalogItemSchema>;
/** Public Kernel record wire shape. */
export type LightAppRecord = z.infer<typeof LightAppRecordSchema>;
/** App get result. */
export type GetLightAppResponse = z.infer<typeof GetLightAppResponseSchema>;
/** Create-app result. */
export type CreateLightAppResponse = z.infer<typeof CreateLightAppResponseSchema>;
/** Update-record body. */
export type UpdateLightAppRecordRequest = z.infer<typeof UpdateLightAppRecordRequestSchema>;
/** Batch body. */
export type LightAppBatchRequest = z.infer<typeof LightAppBatchRequestSchema>;
/** Batch result. */
export type LightAppBatchResponse = z.infer<typeof LightAppBatchResponseSchema>;
/** Retained presentation. */
export type GenerativePresentation = z.infer<typeof GenerativePresentationSchema>;
/** Kernel-records source. */
export type GenerativeUiKernelRecordsSource = z.infer<typeof GenerativeUiKernelRecordsSourceSchema>;
/** Item source. */
export type GenerativeUiItemSource = z.infer<typeof GenerativeUiItemSourceSchema>;
/** Source union. */
export type GenerativeUiSource = z.infer<typeof GenerativeUiSourceSchema>;
/** Action union. */
export type GenerativeUiAction = z.infer<typeof GenerativeUiActionSchema>;
