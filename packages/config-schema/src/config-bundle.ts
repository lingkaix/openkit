import { RETAINED_FORMAT_VERSION } from '@openkit/protocol';
import { z } from 'zod';
import { ClosedAuthorityExtensionEnvelopeSchema } from './boot.js';
import { ConfigKindIdSchema, ConfigScopeKindSchema } from './config-kinds.js';
import { ResourceDigestSchema } from './resource-catalog.js';
import { AuthoredConfigRequiredFeaturesSchema } from './schema-evolution.js';

const CANONICAL_RELATIVE_PATH_PATTERN =
  /^(?![/\\])(?!.*\.\.)(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/;

/** Canonical relative path inside a Setup Bundle (unique, no leading slash, no `..`). */
export const ConfigBundleRelativePathSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(CANONICAL_RELATIVE_PATH_PATTERN, 'Bundle member path must be a canonical relative path.');

/** Typed placeholder replacing local Vault credentials in portable Setup Bundles (S2 §4.8). */
export const UnboundCredentialPlaceholderSchema = z
  .object({
    unboundCredential: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9._:-]+$/, 'Unbound credential slot must use safe identifier characters.'),
  })
  .strict();

export type UnboundCredentialPlaceholder = z.infer<typeof UnboundCredentialPlaceholderSchema>;

/** Ordered document entry in a Setup Bundle v1 manifest. */
export const ConfigBundleDocumentEntrySchema = z
  .object({
    kind: ConfigKindIdSchema,
    instanceId: z.string().min(1),
    path: ConfigBundleRelativePathSchema,
    documentVersion: z.number().int().positive(),
    byteLength: z.number().int().nonnegative(),
    digest: ResourceDigestSchema,
  })
  .strict();

export type ConfigBundleDocumentEntry = z.infer<typeof ConfigBundleDocumentEntrySchema>;

/** Optional digest-verified Supply content entry in a Setup Bundle v1 manifest. */
export const ConfigBundleContentEntrySchema = z
  .object({
    path: ConfigBundleRelativePathSchema,
    byteLength: z.number().int().nonnegative(),
    digest: ResourceDigestSchema,
  })
  .strict();

export type ConfigBundleContentEntry = z.infer<typeof ConfigBundleContentEntrySchema>;

/**
 * Portable Setup Bundle v1 manifest (`openkit config export --bundle`, S2 §4.8).
 *
 * Covers one scope's declarative documents and optional digest-verified Supply content.
 * Rejects mixed-scope bundles, duplicate paths or keys, backups, outward exports, and secrets.
 */
export const ConfigBundleManifestV1Schema = z
  .object({
    schemaVersion: z.literal(RETAINED_FORMAT_VERSION),
    requiredFeatures: AuthoredConfigRequiredFeaturesSchema.default([]),
    scopeKind: ConfigScopeKindSchema,
    documents: z.array(ConfigBundleDocumentEntrySchema).min(1),
    content: z.array(ConfigBundleContentEntrySchema).optional(),
    extensions: ClosedAuthorityExtensionEnvelopeSchema.optional(),
    // Explicitly refuse backup/export markers so a native backup or export can never masquerade as a bundle.
    backupFormatVersion: z.never().optional(),
    exportFormatVersion: z.never().optional(),
    closureVersion: z.never().optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenPaths = new Set<string>();
    const seenKeys = new Set<string>();
    for (const [idx, doc] of manifest.documents.entries()) {
      if (seenPaths.has(doc.path)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate bundle member path: ${doc.path}.`,
          path: ['documents', idx, 'path'],
        });
      }
      seenPaths.add(doc.path);
      const key = `${doc.kind}\0${doc.instanceId}`;
      if (seenKeys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate bundle configuration key: ${doc.kind}/${doc.instanceId}.`,
          path: ['documents', idx, 'instanceId'],
        });
      }
      seenKeys.add(key);
    }
    for (const [idx, item] of (manifest.content ?? []).entries()) {
      if (seenPaths.has(item.path)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate bundle member path: ${item.path}.`,
          path: ['content', idx, 'path'],
        });
      }
      seenPaths.add(item.path);
    }
  });

export type ConfigBundleManifestV1 = z.infer<typeof ConfigBundleManifestV1Schema>;

/** Explicit target bindings supplied by caller on `apply --bundle` for unbound slots/IDs. */
export const ConfigBundleTargetBindingsSchema = z
  .object({
    credentials: z.record(z.string().min(1), z.string().min(1)).default({}),
    principals: z.record(z.string().min(1), z.string().min(1)).default({}),
    resources: z.record(z.string().min(1), z.string().min(1)).default({}),
  })
  .strict();

export type ConfigBundleTargetBindings = z.infer<typeof ConfigBundleTargetBindingsSchema>;
