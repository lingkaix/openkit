import { VaultGrantIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';

export const ConnectorIdSchema = z
  .string()
  .max(128)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/);
export const ConnectorDigestSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const ActionIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const CatalogScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('server') }),
  z.strictObject({ kind: z.literal('workspace'), workspaceId: WorkspaceIdSchema }),
]);
const field = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)
  .refine(
    (name) =>
      !/^(?:constructor|prototype|authorization|headers?|cookie|appkey|secretkey|signature|password|token|url|endpoint|credential|grantId|vaultGrantId)$/i.test(
        name
      )
  );
const unique = (names: string[]) => new Set(names).size === names.length;
const dataClass = z.enum(['public', 'workspace']);
const primitive = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('string'),
    dataClass,
    maxLength: z.int().positive().max(65536),
    enum: z.array(z.string().max(256)).min(1).max(128).refine(unique).optional(),
  }),
  z.strictObject({
    type: z.enum(['number', 'integer']),
    dataClass,
    minimum: z.number(),
    maximum: z.number(),
  }),
  z.strictObject({ type: z.literal('boolean'), dataClass }),
]);

export type ActionObject = {
  type: 'object';
  properties: Record<string, ActionField>;
  required: string[];
};
export type ActionField =
  | z.infer<typeof primitive>
  | ActionObject
  | { type: 'array'; maxItems: number; items: ActionField };
const member: z.ZodType<ActionField> = z.lazy(() =>
  z.union([
    primitive,
    object,
    z.strictObject({
      type: z.literal('array'),
      maxItems: z.int().positive().max(10000),
      items: member,
    }),
  ])
);
const object: z.ZodType<ActionObject> = z.strictObject({
  type: z.literal('object'),
  properties: z.record(field, member),
  required: z.array(field).max(128).refine(unique),
});

// Bound traversal before recursive parsing, including malformed or cyclic values.
function bounded(value: unknown, depth = 0, budget = { nodes: 4096 }): boolean {
  if (depth > 24 || --budget.nodes < 0) return false;
  return (
    !value ||
    typeof value !== 'object' ||
    Object.entries(value).every(
      ([key, item]) => key !== '__proto__' && bounded(item, depth + 1, budget)
    )
  );
}
export const ActionObjectSchema = z.preprocess((value, ctx) => {
  if (bounded(value)) return value;
  ctx.addIssue({ code: 'custom', message: 'Action schema exceeds nesting or size limits.' });
  return z.NEVER;
}, object);

const source = z.discriminatedUnion('from', [
  z.strictObject({ from: z.literal('input'), field }),
  z.strictObject({ from: z.literal('connection'), field: z.literal('corporationId') }),
  z.strictObject({
    from: z.literal('constant'),
    value: z.union([z.literal('POS'), z.boolean(), z.int()]),
  }),
]);
const action = z.strictObject({
  id: ActionIdSchema,
  purpose: z
    .string()
    .min(1)
    .max(512)
    .refine((text) => text === text.trim()),
  effect: z.literal('read'),
  objectType: field,
  targets: z.array(field).min(1).max(8).refine(unique),
  input: ActionObjectSchema,
  output: ActionObjectSchema,
  http: z.strictObject({
    method: z.literal('POST'),
    path: z.enum([
      '/api/v1/bo/shop/queryShopList',
      '/api/v1/report/sale/salesSummary',
      '/api/v1/report/item/dishSummary',
      '/api/v1/bo/menu/getShopMenuInfoV2',
      '/api/v1/local/pos/queryStock',
    ]),
    body: z.record(field, source),
    response: z.enum(['biz-data', 'report']),
  }),
});

const HTTP_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const RESERVED_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'accept',
  'accept-encoding',
  'cookie',
  'proxy-authorization',
  'te',
  'trailer',
  'upgrade',
  'forwarded',
]);

export const GeneralConnectorAuthSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z
    .strictObject({
      kind: z.literal('header'),
      headerName: z.string().min(1).max(128).regex(HTTP_HEADER_NAME),
      scheme: z.enum(['bearer', 'raw']),
    })
    .superRefine((auth, ctx) => {
      const lower = auth.headerName.toLowerCase();
      if (auth.scheme === 'bearer' && lower !== 'authorization') {
        ctx.addIssue({
          code: 'custom',
          message: 'Bearer authentication requires the Authorization header.',
          path: ['headerName'],
        });
      }
      if (RESERVED_AUTH_HEADERS.has(lower) || lower.startsWith('x-forwarded-')) {
        ctx.addIssue({
          code: 'custom',
          message: `Reserved transport header cannot carry authentication: ${auth.headerName}.`,
          path: ['headerName'],
        });
      }
    }),
]);
export type GeneralConnectorAuth = z.infer<typeof GeneralConnectorAuthSchema>;

export const GeneralConnectorConnectionFieldSchema = z.strictObject({
  name: field,
  required: z.boolean().default(true),
  maxLength: z.int().positive().max(4096).default(256),
  description: z.string().min(1).max(256).optional(),
});

const strictConstLiteral = z.union([z.string().max(4096), z.number().finite(), z.boolean()]);

export type StrictJsonSchema =
  | {
      readonly type: 'string';
      readonly maxLength: number;
      readonly enum?: readonly string[] | undefined;
      readonly const?: string | undefined;
      readonly description?: string | undefined;
    }
  | {
      readonly type: 'number' | 'integer';
      readonly minimum: number;
      readonly maximum: number;
      readonly const?: number | undefined;
      readonly description?: string | undefined;
    }
  | {
      readonly type: 'boolean';
      readonly const?: boolean | undefined;
      readonly description?: string | undefined;
    }
  | {
      readonly const: string | number | boolean;
      readonly description?: string | undefined;
    }
  | {
      readonly connectionField: string;
      readonly description?: string | undefined;
    }
  | {
      readonly type: 'array';
      readonly maxItems: number;
      readonly items: StrictJsonSchema;
      readonly description?: string | undefined;
    }
  | StrictJsonSchemaObject;

export interface StrictJsonSchemaObject {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, StrictJsonSchema>>;
  readonly required?: readonly string[] | undefined;
  readonly additionalProperties?: false | undefined;
  readonly description?: string | undefined;
}

const strictJsonScalarSchema = z.union([
  z.strictObject({
    type: z.literal('string'),
    maxLength: z.int().positive().max(65536),
    enum: z.array(z.string().max(256)).min(1).max(128).refine(unique).optional(),
    const: z.string().max(4096).optional(),
    description: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    type: z.enum(['number', 'integer']),
    minimum: z.number().finite(),
    maximum: z.number().finite(),
    const: z.number().finite().optional(),
    description: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    type: z.literal('boolean'),
    const: z.boolean().optional(),
    description: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    const: strictConstLiteral,
    description: z.string().min(1).max(256).optional(),
  }),
  z.strictObject({
    connectionField: field,
    description: z.string().min(1).max(256).optional(),
  }),
]);

const strictJsonMember: z.ZodType<StrictJsonSchema> = z.lazy(() =>
  z.union([
    strictJsonScalarSchema,
    strictJsonObjectInner,
    z.strictObject({
      type: z.literal('array'),
      maxItems: z.int().positive().max(10000),
      items: strictJsonMember,
      description: z.string().min(1).max(256).optional(),
    }),
  ])
);

const strictJsonObjectInner: z.ZodType<StrictJsonSchemaObject> = z.strictObject({
  type: z.literal('object'),
  properties: z.record(z.string().min(1).max(128), strictJsonMember),
  required: z.array(z.string().min(1).max(128)).max(128).refine(unique).optional(),
  additionalProperties: z.literal(false).optional(),
  description: z.string().min(1).max(256).optional(),
});

export const StrictJsonSchemaObjectSchema = z.preprocess((value, ctx) => {
  if (bounded(value)) return value;
  ctx.addIssue({ code: 'custom', message: 'Action JSON Schema exceeds nesting or size limits.' });
  return z.NEVER;
}, strictJsonObjectInner);

export const GeneralConnectorParameterSchema = z.strictObject({
  name: z.string().min(1).max(128),
  in: z.enum(['path', 'query', 'header']),
  required: z.boolean().optional(),
  description: z.string().min(1).max(256).optional(),
  schema: strictJsonScalarSchema,
});
export type GeneralConnectorParameter = z.infer<typeof GeneralConnectorParameterSchema>;

export const GeneralConnectorSuccessRuleSchema = z.strictObject({
  kind: z.literal('absent-or-empty-array'),
  field: z.string().min(1).max(128),
});
export type GeneralConnectorSuccessRule = z.infer<typeof GeneralConnectorSuccessRuleSchema>;

export const GeneralConnectorConditionalWriteSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('header'),
    name: z.enum(['If-Match', 'If-None-Match', 'If-Unmodified-Since']),
    inputField: field,
  }),
  z.strictObject({
    kind: z.literal('body-field'),
    field: z.string().min(1).max(128),
  }),
]);
export type GeneralConnectorConditionalWrite = z.infer<
  typeof GeneralConnectorConditionalWriteSchema
>;

export const GeneralConnectorActionSchema = z.strictObject({
  id: ActionIdSchema,
  purpose: z
    .string()
    .min(1)
    .max(512)
    .refine((text) => text === text.trim()),
  effect: z.enum(['read', 'write']),
  objectType: field,
  targets: z.array(z.string().min(1).max(128)).min(1).max(8).refine(unique),
  dataClass: dataClass.default('workspace'),
  openapi: z.strictObject({
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
    path: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (path) =>
          path.startsWith('/') &&
          !path.includes('?') &&
          !path.includes('#') &&
          !path.includes('\\') &&
          !/(^|\/)\.\.?(\/|$)/.test(path) &&
          !/[\s\p{C}]/u.test(path),
        'OpenAPI path must be a clean relative path starting with /.'
      ),
    parameters: z.array(GeneralConnectorParameterSchema).max(64).optional(),
    requestBody: z
      .strictObject({
        contentType: z.enum(['application/json', 'application/x-www-form-urlencoded']),
        required: z.boolean().optional(),
        schema: StrictJsonSchemaObjectSchema,
      })
      .optional(),
    response: z.strictObject({
      successStatus: z
        .array(z.int().min(200).max(299))
        .min(1)
        .max(8)
        .refine((values) => new Set(values).size === values.length),
      emptyBody: z.literal(true).optional(),
      schema: StrictJsonSchemaObjectSchema.optional(),
      successRule: GeneralConnectorSuccessRuleSchema.optional(),
    }),
    conditionalWrite: GeneralConnectorConditionalWriteSchema.optional(),
  }),
});
export type GeneralConnectorActionDeclaration = z.infer<typeof GeneralConnectorActionSchema>;

export const LegacyConnectorDeclarationSchema = z.strictObject({
  kind: z.literal('http'),
  authentication: z.literal('restosuite-signature'),
  actions: z.array(action).min(1).max(64),
});
export type LegacyConnectorDeclaration = z.infer<typeof LegacyConnectorDeclarationSchema>;

export const GeneralConnectorDeclarationSchema = z.strictObject({
  kind: z.literal('http-openapi'),
  authentication: GeneralConnectorAuthSchema,
  connectionFields: z.array(GeneralConnectorConnectionFieldSchema).max(32).optional(),
  actions: z.array(GeneralConnectorActionSchema).min(1).max(64),
});
export type GeneralConnectorDeclaration = z.infer<typeof GeneralConnectorDeclarationSchema>;

export const ConnectorDeclarationSchema = z.discriminatedUnion('kind', [
  LegacyConnectorDeclarationSchema,
  GeneralConnectorDeclarationSchema,
]);
export type ConnectorDeclaration = z.infer<typeof ConnectorDeclarationSchema>;

export function isGeneralConnectorDeclaration(
  declaration: ConnectorDeclaration
): declaration is GeneralConnectorDeclaration {
  return declaration.kind === 'http-openapi';
}

export const ConnectorShopIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const ConnectorConnectionSchema = z.strictObject({
  connectionId: ConnectorIdSchema,
  region: z.enum(['CN', 'SEA', 'US', 'EU']),
  corporationId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  workspaceIds: z.array(WorkspaceIdSchema).max(256).refine(unique),
  /** Allowed shop IDs for connector reads. Omitting `shopIds` means no shop may be read (not every shop) and leaves the connector digest unchanged. */
  shopIds: z.array(ConnectorShopIdSchema).max(512).refine(unique).optional(),
  grants: z
    .strictObject({ appKey: VaultGrantIdSchema, secretKey: VaultGrantIdSchema })
    .refine((g) => g.appKey !== g.secretKey),
});
export type ConnectorConnection = z.infer<typeof ConnectorConnectionSchema>;

export const GeneralConnectorEndpointSchema = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    return (
      parsed.protocol === 'https:' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  }, 'General connector endpoints must be credential-free HTTPS URLs without query or fragment.');

export const GeneralConnectorConnectionSchema = z
  .strictObject({
    kind: z.literal('http-openapi'),
    connectionId: ConnectorIdSchema,
    endpoint: GeneralConnectorEndpointSchema,
    accountId: z
      .string()
      .min(1)
      .max(128)
      .refine((v) => v === v.trim()),
    connectionValues: z.record(field, z.string().max(4096)).default({}),
    workspaceIds: z.array(WorkspaceIdSchema).max(256).refine(unique),
    audiences: z.strictObject({
      people: z.boolean(),
      workers: z.boolean(),
    }),
    grants: z.strictObject({
      people: z.strictObject({ secret: VaultGrantIdSchema }).optional(),
      workers: z.strictObject({ secret: VaultGrantIdSchema }).optional(),
    }),
  })
  .superRefine((conn, ctx) => {
    if (
      conn.grants.people?.secret &&
      conn.grants.workers?.secret &&
      conn.grants.people.secret === conn.grants.workers.secret
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'People and Worker audiences must use distinct Vault grants.',
        path: ['grants'],
      });
    }
  });
export type GeneralConnectorConnection = z.infer<typeof GeneralConnectorConnectionSchema>;

export const AnyConnectorConnectionSchema = z.union([
  ConnectorConnectionSchema,
  GeneralConnectorConnectionSchema,
]);
export type AnyConnectorConnection = z.infer<typeof AnyConnectorConnectionSchema>;

export function isGeneralConnectorConnection(
  connection: AnyConnectorConnection
): connection is GeneralConnectorConnection {
  return 'kind' in connection && connection.kind === 'http-openapi';
}

export const ConnectorEntrySchema = z.strictObject({
  id: ConnectorIdSchema,
  removed: z.boolean(),
  currentDigest: ConnectorDigestSchema.nullable(),
  binding: z
    .strictObject({
      revision: z.int().positive(),
      enabled: z.boolean(),
      connection: AnyConnectorConnectionSchema,
    })
    .nullable(),
});
export const ConnectorVersionSchema = z.strictObject({
  entryId: ConnectorIdSchema,
  digest: ConnectorDigestSchema,
  createdAt: z.iso.datetime(),
  declaration: ConnectorDeclarationSchema,
});
export const ConnectorCatalogSchema = z.strictObject({
  entries: z.array(ConnectorEntrySchema),
  versions: z.array(ConnectorVersionSchema),
});

/** The owner comes from the installation, independently of the consuming Workspace. */
export type ResourceCatalogOwner = z.infer<typeof CatalogScopeSchema>;
export interface ConnectorSelection {
  readonly owner: ResourceCatalogOwner;
  readonly entryId: string;
  readonly version: { readonly digest: string; readonly declaration: ConnectorDeclaration };
  readonly connection: AnyConnectorConnection;
}

/** Trusted selection facts for legacy signature HTTP connectors. */
export interface LegacyConnectorAction {
  readonly kind?: 'http';
  readonly key: {
    origin: 'connector';
    scope: ResourceCatalogOwner;
    entryId: string;
    actionId: string;
  };
  readonly workspaceId: string;
  readonly version: string;
  readonly bindingRevision: number;
  readonly connection: ConnectorConnection;
  readonly dataClass: 'workspace';
  readonly authentication: LegacyConnectorDeclaration['authentication'];
  readonly action: LegacyConnectorDeclaration['actions'][number];
}

/** Trusted selection facts for general OpenAPI-subset HTTP connectors. */
export interface GeneralConnectorAction {
  readonly kind: 'http-openapi';
  readonly key: {
    origin: 'connector';
    scope: ResourceCatalogOwner;
    entryId: string;
    actionId: string;
  };
  readonly workspaceId: string;
  readonly version: string;
  readonly bindingRevision: number;
  readonly connection: GeneralConnectorConnection;
  readonly dataClass: 'public' | 'workspace';
  readonly authentication: GeneralConnectorDeclaration['authentication'];
  readonly connectionFields: readonly z.infer<typeof GeneralConnectorConnectionFieldSchema>[];
  readonly action: GeneralConnectorActionDeclaration;
}

/** Trusted selection facts for native use. The public description omits the Connection and HTTP mapping. */
export type ConnectorAction = LegacyConnectorAction | GeneralConnectorAction;

export function isGeneralConnectorAction(
  actionPin: ConnectorAction
): actionPin is GeneralConnectorAction {
  return actionPin.kind === 'http-openapi';
}
