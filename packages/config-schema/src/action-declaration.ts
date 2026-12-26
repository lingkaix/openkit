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

export const ConnectorDeclarationSchema = z.strictObject({
  kind: z.literal('http'),
  authentication: z.literal('restosuite-signature'),
  actions: z.array(action).min(1).max(64),
});
export type ConnectorDeclaration = z.infer<typeof ConnectorDeclarationSchema>;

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

export const ConnectorEntrySchema = z.strictObject({
  id: ConnectorIdSchema,
  removed: z.boolean(),
  currentDigest: ConnectorDigestSchema.nullable(),
  binding: z
    .strictObject({
      revision: z.int().positive(),
      enabled: z.boolean(),
      connection: ConnectorConnectionSchema,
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
  readonly connection: ConnectorConnection;
}

/** Trusted selection facts for native use. The public description omits the Connection and HTTP mapping. */
export interface ConnectorAction {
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
  readonly authentication: ConnectorDeclaration['authentication'];
  readonly action: ConnectorDeclaration['actions'][number];
}
