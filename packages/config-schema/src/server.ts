import { isAbsolute } from 'node:path';
import {
  DeploymentIdSchema,
  KnowledgeBaseIdSchema,
  PolicyDocumentV1Schema,
  RETAINED_FORMAT_VERSION,
} from '@openkit/protocol';

import { HARNESS_DEFAULT_MAX_ACTIVE_TURNS } from '@openkit/worker-protocol';
import { z } from 'zod';
import { KnowledgeMaintenanceSchema } from './knowledge-maintenance.js';
import { KnowledgeMountsSchema, validateKnowledgeMountBinding } from './knowledge-mounts.js';
import { AuthoredConfigRequiredFeaturesSchema } from './schema-evolution.js';
import { SecurityConfigSchema } from './security.js';

/** Combined native stderr/log bytes selected once per admitted Turn package. */
export const DEFAULT_NATIVE_LOG_MAX_BYTES = 16 * 1024 * 1024;

/** Native log policy and selected AEP bound; historical absence is not defaulted here. */
export const NativeLogMaxBytesSchema = z.number().int().positive();

/** Exact HTTP or HTTPS origin accepted by browser-facing server configuration. */
const HttpOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  }, 'Expected an exact HTTP or HTTPS origin.');

/**
 * Core deployment mode loaded from server config.
 */
export const CoreModeSchema = z.enum(['local', 'server']);

/**
 * Core deployment mode.
 */
export type CoreMode = z.infer<typeof CoreModeSchema>;

/**
 * Operator defaults loaded from OpenKit server config.
 */
export const OpenKitConfigDefaultsSchema = z
  .object({
    defaultAgentId: z.string().min(1).optional(),
  })
  .strict();

/**
 * HTTP bind configuration for the NanoCore server.
 */
export const OpenKitServerBindSchema = z
  .object({
    host: z.string().min(1).optional(),
    port: z.number().int().min(1).max(65_535).optional(),
  })
  .strict();

/**
 * CORS configuration for the NanoCore server.
 */
export const OpenKitCorsSchema = z
  .object({
    origins: z.array(HttpOriginSchema).optional(),
  })
  .strict();

/**
 * Public server networking configuration.
 */
export const OpenKitServerRuntimeSchema = z
  .object({
    /** Free Data Root capacity retained after all admitted pending file writes; default 1,000,000,000 bytes. */
    fileReserveBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    bind: OpenKitServerBindSchema.optional(),
    cors: OpenKitCorsSchema.optional(),
    publicBaseUrl: HttpOriginSchema.optional(),
  })
  .strict();

/**
 * Auth sign-up policy configuration.
 */
export const OpenKitAuthSignupSchema = z
  .object({
    enabled: z.boolean().optional(),
  })
  .strict();

/**
 * Server auth configuration.
 */
export const OpenKitAuthConfigSchema = z
  .object({
    signup: OpenKitAuthSignupSchema.optional(),
    /** Administrator-selected rightmost proxy hops; absence trusts only the transport peer. */
    trustedProxyHops: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict();

/**
 * Vault backend selection configuration.
 */
export const OpenKitVaultConfigSchema = z
  .object({
    encryptedFile: z
      .object({
        keyFilePath: z.string().min(1).refine(isAbsolute, 'Vault key file path must be absolute.'),
      })
      .strict()
      .optional(),
  })
  .strict();

/** Fixed file-backed credential paths for one configured NanoHost slot. */
export const OpenKitNanoHostCredentialSlotSchema = z
  .object({
    companionPath: z.string().min(1).refine(isAbsolute, 'Companion path must be absolute.'),
    secretPath: z.string().min(1).refine(isAbsolute, 'Secret path must be absolute.'),
  })
  .strict()
  .refine(
    (value) => value.companionPath !== value.secretPath,
    'NanoHost credential secret and companion paths must be distinct.'
  );

/** Dedicated native HTTP/2 listener bind for one configured NanoHost. */
export const OpenKitNanoHostBindSchema = z
  .object({
    host: z.string().trim().min(1),
    port: z.number().int().min(1).max(65_535),
  })
  .strict();

const RawSecretPattern =
  /(^|[^A-Za-z0-9_])(sk-[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_-]+|okt_[A-Za-z0-9_-]+)/;

/**
 * Rejects raw-secret-shaped strings in NanoHost deployment configuration.
 *
 * @param value Candidate value.
 * @param ctx Zod refinement context.
 * @param path Path to the value.
 */
function addRawSecretIssues(
  value: unknown,
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  if (typeof value === 'string') {
    if (RawSecretPattern.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'NanoHost deployment configuration must not contain raw-secret-shaped strings.',
        path,
      });
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      addRawSecretIssues(item, ctx, [...path, index]);
    }
    return;
  }

  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      addRawSecretIssues(item, ctx, [...path, key]);
    }
  }
}

/** Default aggregate active-Turn bound for one shared Sandbox. */
export const NANO_HOST_DEFAULT_MAX_ACTIVE_TURNS = HARNESS_DEFAULT_MAX_ACTIVE_TURNS;

/**
 * Secret-free NanoHost deployment projection loaded from server config.
 *
 * Carries a default NanoHost identity, optional additional identities, a NanoCore rendezvous endpoint,
 * and non-secret credential reference. Raw `okt_` material, Cell topology keys,
 * and unknown fields are rejected.
 */
export const OpenKitNanoHostConfigSchema = z
  .object({
    bind: OpenKitNanoHostBindSchema,
    credentialRef: z.string().min(1),
    credentialSlots: z
      .object({
        A: OpenKitNanoHostCredentialSlotSchema,
        B: OpenKitNanoHostCredentialSlotSchema,
      })
      .strict(),
    /** Optional assertion of the Data Root deployment ID used at enrollment. */
    deploymentId: DeploymentIdSchema.optional(),
    identityId: z.string().min(1),
    /** Other enrolled Hosts eligible for dispatch on this deployment after restart. */
    additionalIdentityIds: z.array(z.string().min(1).max(256)).optional(),
    /** Positive backend-private Sandbox bound; omission uses the current default. */
    maxActiveTurnsPerSandbox: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    /** Positive concurrent Sandbox bound on the configured NanoHost; omission uses the Host machine default. */
    maxSandboxes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    rendezvousUrl: HttpOriginSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
    const identities = new Set([value.identityId]);
    for (const [index, id] of (value.additionalIdentityIds ?? []).entries()) {
      if (id !== id.trim() || identities.has(id)) {
        ctx.addIssue({
          code: 'custom',
          message:
            'Additional NanoHost identities must be distinct and have no surrounding whitespace.',
          path: ['additionalIdentityIds', index],
        });
      }
      identities.add(id);
    }
    const paths = [
      value.credentialSlots.A.secretPath,
      value.credentialSlots.A.companionPath,
      value.credentialSlots.B.secretPath,
      value.credentialSlots.B.companionPath,
    ];
    if (new Set(paths).size !== paths.length) {
      ctx.addIssue({
        code: 'custom',
        message: 'NanoHost credential slot paths must be distinct.',
        path: ['credentialSlots'],
      });
    }
  });

/**
 * Restricted SSH identity used by NanoCore to invoke the installed App-update helper.
 *
 * Request data cannot choose the helper command, repository, Docker socket, or target path.
 * The identity and known-hosts files are absolute host paths mounted as protected secrets.
 */
export const OpenKitAppUpdateConfigSchema = z
  .object({
    host: z.string().trim().min(1),
    identityFile: z
      .string()
      .min(1)
      .refine(isAbsolute, 'App-update identity file path must be absolute.'),
    knownHostsFile: z
      .string()
      .min(1)
      .refine(isAbsolute, 'App-update known-hosts file path must be absolute.'),
    port: z.number().int().min(1).max(65_535),
    user: z.string().trim().min(1),
  })
  .strict()
  .refine(
    (value) => value.identityFile !== value.knownHostsFile,
    'App-update identity and known-hosts paths must be distinct.'
  )
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
  });

/** Public Discord identity and an operator-held environment reference, consumed only at startup. */
export const OpenKitChannelsConfigSchema = z
  .object({
    discord: z
      .object({
        applicationId: z.string().regex(/^[0-9]{1,20}$/),
        publicKey: z.string().regex(/^[a-fA-F0-9]{64}$/),
        botTokenRef: z
          .string()
          .regex(/^env:[A-Z][A-Z0-9_]*$/)
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** File-backed NanoCore configuration schema. */
export const OpenKitConfigSchema = z
  .object({
    /** Fixed scope binding after Knowledge Base creation; parsing never allocates an ID. */
    defaultKnowledgeBaseId: KnowledgeBaseIdSchema.optional(),
    knowledgeMounts: KnowledgeMountsSchema.optional(),
    knowledgeMaintenance: KnowledgeMaintenanceSchema.optional(),
    appUpdate: OpenKitAppUpdateConfigSchema.optional(),
    channels: OpenKitChannelsConfigSchema.optional(),
    auth: OpenKitAuthConfigSchema.optional(),
    defaults: OpenKitConfigDefaultsSchema.optional(),
    mode: CoreModeSchema.optional(),
    policy: z
      .object({
        mediation: PolicyDocumentV1Schema.optional(),
        workDataCapture: z
          .object({
            value: z.enum(['off', 'on']).default('on'),
            nativeLogMaxBytes: NativeLogMaxBytesSchema.default(DEFAULT_NATIVE_LOG_MAX_BYTES),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    nanohost: OpenKitNanoHostConfigSchema.optional(),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    server: OpenKitServerRuntimeSchema.optional(),
    security: SecurityConfigSchema.optional(),
    vault: OpenKitVaultConfigSchema.optional(),
  })
  .strip()
  .superRefine((config, context) => {
    validateKnowledgeMountBinding(config, context);
    if (config.channels?.discord && !config.server?.publicBaseUrl?.startsWith('https://'))
      context.addIssue({
        code: 'custom',
        path: ['server', 'publicBaseUrl'],
        message: 'Discord requires a public HTTPS App origin for authenticated request links.',
      });
  });

/**
 * File-backed NanoCore configuration.
 */
export type OpenKitConfig = z.infer<typeof OpenKitConfigSchema>;

/**
 * Restricted SSH identity for the installed App-update helper.
 */
export type OpenKitAppUpdateConfig = z.infer<typeof OpenKitAppUpdateConfigSchema>;

/**
 * Secret-free NanoHost deployment projection.
 */
export type OpenKitNanoHostConfig = z.infer<typeof OpenKitNanoHostConfigSchema>;
