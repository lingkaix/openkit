import { ActorRefSchema, RequestIdSchema, TimestampSchema } from '@openkit/protocol';
import {
  CreateLightAppResponseSchema,
  LIGHT_APP_CAPABILITIES,
  LightAppCatalogItemSchema,
  LightAppFieldValueSchema,
  LightAppRecordSchema,
  LightAppSchemaInputSchema,
} from '@openkit/protocol/retained';
import { z } from 'zod';

/** A consistent app recovery copy captured before one-way migration. */
export const LightAppSnapshotSchema = z
  .object({
    snapshotId: z.string().uuid(),
    createdAt: TimestampSchema,
    reason: z.enum(['definition-migration', 'kernel-format-migration']),
    appRevision: z.number().int().positive(),
    schemaRevision: z.number().int().positive(),
    definitionVersion: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    kernelFormatVersion: z.number().int().positive(),
    digest: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();

/** Inspectable recovery-copy metadata. */
export type LightAppSnapshot = z.infer<typeof LightAppSnapshotSchema>;

/** Available recovery copies for one app. */
export const ListLightAppSnapshotsResponseSchema = z
  .object({
    snapshots: z.array(LightAppSnapshotSchema),
  })
  .strict();

/** Exact app revision and explicit recovery copy required for data-discarding restore. */
export const RollbackLightAppSnapshotRequestSchema = z
  .object({
    expectedAppRevision: z.number().int().positive(),
    snapshotId: z.string().uuid(),
  })
  .strict();

/** Paged Light App catalog. */
export const ListLightAppsResponseSchema = z
  .object({
    page: z.number().int().positive(),
    perPage: z.number().int().positive().max(LIGHT_APP_CAPABILITIES.maxSelectValues),
    totalItems: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
    items: z.array(LightAppCatalogItemSchema),
  })
  .strict();

/** Create-app body is the schema proposal. */
export const CreateLightAppRequestSchema = LightAppSchemaInputSchema;

/** Snapshot restore returns the app authority selected by the recovery copy. */
export const RollbackLightAppSnapshotResponseSchema = CreateLightAppResponseSchema;

/** Schema update body. */
export const UpdateLightAppSchemaRequestSchema = z
  .object({
    expectedAppRevision: z.number().int().positive(),
    expectedSchemaRevision: z.number().int().positive(),
    schema: LightAppSchemaInputSchema,
  })
  .strict();

/** Schema update result. */
export const UpdateLightAppSchemaResponseSchema = CreateLightAppResponseSchema;

/** Retire-app body. */
export const RetireLightAppRequestSchema = z
  .object({
    expectedAppRevision: z.number().int().positive(),
  })
  .strict();

/** Retire-app result. */
export const RetireLightAppResponseSchema = CreateLightAppResponseSchema;

/** Record list result. */
export const ListLightAppRecordsResponseSchema = z
  .object({
    page: z.number().int().positive(),
    perPage: z.number().int().positive().max(LIGHT_APP_CAPABILITIES.maxSelectValues),
    totalItems: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
    schemaRevision: z.number().int().positive(),
    completeResult: z.boolean(),
    items: z.array(LightAppRecordSchema),
  })
  .strict();

/** Single-record get result. */
export const GetLightAppRecordResponseSchema = LightAppRecordSchema;

/** Create-record body. */
export const CreateLightAppRecordRequestSchema = z
  .object({
    schemaRevision: z.number().int().positive(),
    data: z.record(z.string(), LightAppFieldValueSchema),
  })
  .strict();

/** Create-record result. */
export const CreateLightAppRecordResponseSchema = LightAppRecordSchema;

/** Update-record result. */
export const UpdateLightAppRecordResponseSchema = LightAppRecordSchema;

/** Actor lineage retained with Kernel mutations; not part of the public record wire shape. */
export const LightAppMutationActorSchema = ActorRefSchema;

/** Request identity required by Kernel mutation headers. */
export const LightAppRequestIdSchema = RequestIdSchema;

/** Create-app body. */
export type CreateLightAppRequest = z.infer<typeof CreateLightAppRequestSchema>;
/** Catalog list result. */
export type ListLightAppsResponse = z.infer<typeof ListLightAppsResponseSchema>;
/** Schema update body. */
export type UpdateLightAppSchemaRequest = z.infer<typeof UpdateLightAppSchemaRequestSchema>;
/** Schema update result. */
export type UpdateLightAppSchemaResponse = z.infer<typeof UpdateLightAppSchemaResponseSchema>;
/** Retire-app body. */
export type RetireLightAppRequest = z.infer<typeof RetireLightAppRequestSchema>;
/** Retire-app result. */
export type RetireLightAppResponse = z.infer<typeof RetireLightAppResponseSchema>;
/** Record list result. */
export type ListLightAppRecordsResponse = z.infer<typeof ListLightAppRecordsResponseSchema>;
/** Record get result. */
export type GetLightAppRecordResponse = z.infer<typeof GetLightAppRecordResponseSchema>;
/** Create-record body. */
export type CreateLightAppRecordRequest = z.infer<typeof CreateLightAppRecordRequestSchema>;
/** Update-record result. */
export type UpdateLightAppRecordResponse = z.infer<typeof UpdateLightAppRecordResponseSchema>;
/** Snapshot inventory result. */
export type ListLightAppSnapshotsResponse = z.infer<typeof ListLightAppSnapshotsResponseSchema>;
/** Explicit snapshot restore request. */
export type RollbackLightAppSnapshotRequest = z.infer<typeof RollbackLightAppSnapshotRequestSchema>;
/** Snapshot restore result. */
export type RollbackLightAppSnapshotResponse = z.infer<
  typeof RollbackLightAppSnapshotResponseSchema
>;
