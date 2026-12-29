import { DeploymentIdSchema, RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { z } from 'zod';
import { ClosedAuthorityExtensionEnvelopeSchema } from './config-identity.js';
import { AuthoredConfigRequiredFeaturesSchema } from './schema-evolution.js';
import {
  addNanoHostIdentityIssues,
  CoreModeSchema,
  OpenKitNanoHostAdditionalIdentityIdsSchema,
  OpenKitNanoHostBindSchema,
  OpenKitNanoHostCredentialSlotSchema,
  OpenKitServerBindSchema,
  OpenKitVaultConfigSchema,
} from './server.js';

const HttpOriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value;
  }, 'Expected an exact HTTP or HTTPS origin.');

const RawSecretPattern =
  /(^|[^A-Za-z0-9_])(sk-[A-Za-z0-9_-]+|hf_[A-Za-z0-9_-]+|ghp_[A-Za-z0-9_-]+|okt_[A-Za-z0-9_-]+)/;

function addRawSecretIssues(
  value: unknown,
  ctx: z.RefinementCtx,
  path: Array<string | number>
): void {
  if (typeof value === 'string') {
    if (RawSecretPattern.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Boot configuration must not contain raw-secret-shaped strings.',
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

export { ClosedAuthorityExtensionEnvelopeSchema };

/** Pre-database server bind section in `DATA_ROOT/config/boot.jsonc`. */
export const BootServerConfigSchema = z
  .object({
    bind: OpenKitServerBindSchema,
  })
  .strict();

/** Pre-database NanoHost listener and enrollment slot wiring in `DATA_ROOT/config/boot.jsonc`. */
export const BootNanoHostConfigSchema = z
  .object({
    bind: OpenKitNanoHostBindSchema,
    credentialRef: z.string().min(1),
    credentialSlots: z
      .object({
        A: OpenKitNanoHostCredentialSlotSchema,
        B: OpenKitNanoHostCredentialSlotSchema,
      })
      .strict(),
    deploymentId: DeploymentIdSchema.optional(),
    identityId: z.string().min(1),
    /** Other enrolled Hosts eligible for dispatch on this deployment after restart. */
    additionalIdentityIds: OpenKitNanoHostAdditionalIdentityIdsSchema,
    rendezvousUrl: HttpOriginSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
    addNanoHostIdentityIssues(value, ctx);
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
 * Closed pre-database bootstrap document (`DATA_ROOT/config/boot.jsonc`).
 *
 * Core reads this file once at startup before opening SQLite and never creates, edits, renames,
 * or removes it. Runtime capacities, authentication settings, Policy, defaults, and credentials
 * are explicitly excluded and rejected.
 */
export const BootV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    mode: CoreModeSchema.optional(),
    server: BootServerConfigSchema.optional(),
    vault: OpenKitVaultConfigSchema.optional(),
    nanohost: BootNanoHostConfigSchema.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    addRawSecretIssues(value, ctx, []);
    if (value.server?.bind.port !== undefined && value.nanohost?.bind.port !== undefined) {
      if (value.server.bind.port === value.nanohost.bind.port) {
        ctx.addIssue({
          code: 'custom',
          message: 'App listener port and NanoHost listener port must be distinct.',
          path: ['nanohost', 'bind', 'port'],
        });
      }
    }
  });

/** Parsed pre-database process bootstrap document. */
export type BootV1 = z.infer<typeof BootV1Schema>;

/** Parsed pre-database NanoHost listener and enrollment configuration. */
export type BootNanoHostConfig = z.infer<typeof BootNanoHostConfigSchema>;
