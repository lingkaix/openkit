import { readRetainedV1, TimestampSchema, WorkspaceIdSchema } from '@openkit/protocol';
import { z } from 'zod';
import type { WorkspaceDb } from '../storage/db.js';
import type { FilesystemSnapshotManifest } from './filesystem-workspace-sync.js';

/** Retained native manifest predicates; SQL owns the outer marker independently of wire schemas. */
export const StoredFilesystemSnapshotManifestV1Schema = z
  .object({
    workspaceId: WorkspaceIdSchema,
    resourceId: z.string(),
    contentDigest: z.string(),
    createdAt: TimestampSchema,
    entries: z.array(
      z
        .object({
          path: z
            .string()
            .refine(
              (path) =>
                path.length > 0 &&
                !path.startsWith('/') &&
                !/(^|\/)\.\.(\/|$)/.test(path) &&
                !path.includes('\0'),
              { message: 'Unsafe filesystem workspace path.' }
            ),
          kind: z.enum(['file', 'directory', 'symlink', 'ignored']),
          size: z.number().int().nonnegative().nullable(),
          digest: z.string().nullable(),
          permissions: z
            .string()
            .regex(/^0[0-7]{3}$/)
            .nullable(),
          writable: z.boolean(),
          ignoreReason: z.string().nullable(),
        })
        .strip()
    ),
  })
  .strip();

const StoredFilesystemStagingPayloadV1Schema = z
  .object({
    before: StoredFilesystemSnapshotManifestV1Schema,
    stagingRootIdentity: z.string(),
    targetRootIdentity: z.string(),
  })
  .strip();

/** Internal filesystem staging root record. */
export interface FilesystemWorkspaceStagingRootRecord {
  /** Workspace that owns the staged review. */
  readonly workspaceId: string;
  /** Staged workspace review id. */
  readonly reviewId: string;
  /** Workspace change set staged for review. */
  readonly changeSetId: string;
  /** Internal host staging root path. */
  readonly stagingRootPath: string;
  /** Stable device and inode identity for the staging root. */
  readonly stagingRootIdentity: string;
  /** Internal host target root path. */
  readonly targetRootPath: string;
  /** Stable device and inode identity for the target root. */
  readonly targetRootIdentity: string;
  /** Snapshot captured before worker execution. */
  readonly before: FilesystemSnapshotManifest;
  /** Record creation timestamp. */
  readonly createdAt: string;
  /** Latest update timestamp. */
  readonly updatedAt: string;
}

interface FilesystemWorkspaceStagingRootRow {
  readonly schemaVersion: unknown;
  readonly workspace_id: string;
  readonly review_id: string;
  readonly change_set_id: string;
  readonly staging_root_path: string;
  readonly target_root_path: string;
  readonly before_manifest_json: string;
  readonly created_at: string;
  readonly updated_at: string;
}

/**
 * Reads one internal filesystem staging root lookup.
 *
 * @param workspaceDb Open workspace-scope database handle.
 * @param workspaceId Workspace id.
 * @param reviewId Staged workspace review id.
 * @returns Stored staging root record, or null.
 */
export function getFilesystemWorkspaceStagingRoot(
  workspaceDb: WorkspaceDb,
  workspaceId: string,
  reviewId: string
): FilesystemWorkspaceStagingRootRecord | null {
  const row = workspaceDb.sqlite
    .prepare(
      `SELECT
        schema_version AS schemaVersion,
        workspace_id,
        review_id,
        change_set_id,
        staging_root_path,
        target_root_path,
        before_manifest_json,
        created_at,
        updated_at
      FROM workspace_filesystem_staging_roots
      WHERE workspace_id = ? AND review_id = ?`
    )
    .get(workspaceId, reviewId) as FilesystemWorkspaceStagingRootRow | undefined;

  if (!row) {
    return null;
  }

  const payload = readRetainedV1(row, () =>
    createFilesystemStagingPayloadFromJson(row.before_manifest_json)
  );
  return {
    before: payload.before,
    changeSetId: row.change_set_id,
    createdAt: row.created_at,
    reviewId: row.review_id,
    stagingRootIdentity: payload.stagingRootIdentity,
    stagingRootPath: row.staging_root_path,
    targetRootIdentity: payload.targetRootIdentity,
    targetRootPath: row.target_root_path,
    updatedAt: row.updated_at,
    workspaceId: row.workspace_id,
  };
}

/**
 * Parses a stored filesystem staging payload.
 *
 * @param json Stored manifest JSON.
 * @returns Filesystem snapshot plus root identities.
 * @throws SyntaxError or ZodError for invalid retained payload bytes or known fields.
 */
export function createFilesystemStagingPayloadFromJson(json: string): {
  readonly before: FilesystemSnapshotManifest;
  readonly stagingRootIdentity: string;
  readonly targetRootIdentity: string;
} {
  const payload: unknown = JSON.parse(json);
  const validated = StoredFilesystemStagingPayloadV1Schema.parse(payload);
  // Exact replay compares serialized manifests. Validate without changing their property order
  // or dropping descriptive annotations that were already part of that retained replay tuple.
  const original = payload as { readonly before: FilesystemSnapshotManifest };
  return {
    before: original.before,
    stagingRootIdentity: validated.stagingRootIdentity,
    targetRootIdentity: validated.targetRootIdentity,
  };
}
