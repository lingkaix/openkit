import { RETAINED_FORMAT_VERSION, UserIdSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';

const SHA256_DIGEST = /^sha256:[a-f0-9]{64}$/;

/** Canonical lowercase SHA-256 digest. */
export const ResourceDigestSchema = z.string().regex(SHA256_DIGEST);

/** Ordered, non-secret observations of the references used by a proposed configuration. */
export const ConfigReadSetDependencySchema = z.strictObject({
  kind: z.string().min(1),
  target: z.string().min(1),
  status: z.enum([
    'resolved',
    'retained-unavailable',
    'dependent-unavailable',
    'initial-provision',
  ]),
  revisionId: ResourceDigestSchema.nullable().optional(),
  digest: ResourceDigestSchema.nullable().optional(),
  detail: z.string().min(1).optional(),
});
export type ConfigReadSetDependency = z.infer<typeof ConfigReadSetDependencySchema>;

/** Only a key that has never been published has no revision. Removal leaves a revision. */
export const ConfigReadSetSchema = z.strictObject({
  expectedRevision: ResourceDigestSchema.nullable(),
  targetGeneration: ResourceDigestSchema,
  dependencies: z.array(ConfigReadSetDependencySchema),
});
export type ConfigReadSet = z.infer<typeof ConfigReadSetSchema>;

/** An edit of an existing document cannot be based on absence. */
export const ExistingConfigReadSetSchema = ConfigReadSetSchema.extend({
  expectedRevision: ResourceDigestSchema,
});

/** Closed authority extension envelope: v1 accepts no unregistered keys. */
export const ClosedAuthorityExtensionEnvelopeSchema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
  })
  .strict();

/** Closed scope kinds owning standing configuration revisions (S2 §4.6). */
export const ConfigScopeKindSchema = z.enum(['server', 'workspace', 'user']);
export type ConfigScopeKind = z.infer<typeof ConfigScopeKindSchema>;

/** Closed registered standing configuration kind identifiers (S2 §4.7). */
export const CONFIG_KIND_IDS = [
  'policy',
  'server.runtime',
  'gateway',
  'model-presets',
  'model-catalog',
  'provider',
  'subscription',
  'local-ai',
  'agent',
  'internal-roles',
  'workspace.settings',
  'workspace.data-sources',
  'user.preferences',
  'supply.catalog',
] as const;

export const ConfigKindIdSchema = z.enum(CONFIG_KIND_IDS);
export type ConfigKindId = z.infer<typeof ConfigKindIdSchema>;

/** Closed activation horizons governing when committed edits take effect (S2 §4.8). */
export const ConfigActivationHorizonSchema = z.enum([
  'immediate',
  'turn-admission',
  'sandbox-quiescence',
  'process-restart',
]);
export type ConfigActivationHorizon = z.infer<typeof ConfigActivationHorizonSchema>;

/** Authority classification determining whether unknown keys fail closed or preserve with warning. */
export type ConfigAuthorityClass = 'authority' | 'descriptive';

/** Static metadata table for every S2 registered configuration kind. */
export const CONFIG_KIND_METADATA: Readonly<
  Record<
    ConfigKindId,
    {
      readonly supportedScopes: readonly ConfigScopeKind[];
      readonly singleton: boolean;
      readonly removable: boolean;
      readonly authorityClass: ConfigAuthorityClass;
      readonly documentVersion: 1 | 2;
      readonly defaultHorizon: ConfigActivationHorizon;
    }
  >
> = {
  policy: {
    supportedScopes: ['server', 'workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  'server.runtime': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  gateway: {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'model-presets': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'model-catalog': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  provider: {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'immediate',
  },
  subscription: {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  'local-ai': {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'authority',
    documentVersion: 1,
    defaultHorizon: 'immediate',
  },
  agent: {
    supportedScopes: ['server'],
    singleton: false,
    removable: true,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
  'internal-roles': {
    supportedScopes: ['server'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'workspace.settings': {
    supportedScopes: ['workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
  'workspace.data-sources': {
    supportedScopes: ['workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
  'user.preferences': {
    supportedScopes: ['user'],
    singleton: true,
    removable: false,
    authorityClass: 'descriptive',
    documentVersion: 1,
    defaultHorizon: 'turn-admission',
  },
  'supply.catalog': {
    supportedScopes: ['server', 'workspace'],
    singleton: true,
    removable: false,
    authorityClass: 'authority',
    documentVersion: 2,
    defaultHorizon: 'turn-admission',
  },
};

/** Complete four-part key identifying one standing configuration entity (S2 §4.6). */
export const ConfigEntityKeySchema = z
  .object({
    scopeKind: ConfigScopeKindSchema,
    ownerId: z.string().min(1),
    kind: ConfigKindIdSchema,
    instanceId: z.string().min(1),
  })
  .strict()
  .superRefine((key, ctx) => {
    if (key.scopeKind === 'server' && key.ownerId !== 'server') {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'Server scope ownerId must be "server".',
      });
    }
    if (key.scopeKind === 'workspace' && !WorkspaceIdSchema.safeParse(key.ownerId).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'Workspace scope ownerId must be a valid Workspace ID.',
      });
    }
    if (key.scopeKind === 'user' && !UserIdSchema.safeParse(key.ownerId).success) {
      ctx.addIssue({
        code: 'custom',
        path: ['ownerId'],
        message: 'User scope ownerId must be a valid User ID.',
      });
    }
    const meta = CONFIG_KIND_METADATA[key.kind];
    if (!meta.supportedScopes.includes(key.scopeKind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['scopeKind'],
        message: `Configuration kind "${key.kind}" is not valid for scope "${key.scopeKind}".`,
      });
    }
    if (meta.singleton && key.instanceId !== 'default') {
      ctx.addIssue({
        code: 'custom',
        path: ['instanceId'],
        message: `Singleton configuration kind "${key.kind}" requires instanceId "default".`,
      });
    }
  });
export type ConfigEntityKey = z.infer<typeof ConfigEntityKeySchema>;
