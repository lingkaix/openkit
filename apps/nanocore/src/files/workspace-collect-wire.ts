import { z } from 'zod';

/**
 * The code of a Turn whose files have a secret in them. The person has to remove it. Every other failed
 * collection is a fault of the system.
 */
export const WORKER_FILES_CONTAIN_SECRET = 'worker_files_contain_secret';

/** Private-store references always use SHA-1, independently of the transport digest. */
export const WorkspaceSnapshotPairSchema = z.object({
  tree: z.string().regex(/^[0-9a-f]{40}$/),
  manifest: z.string().regex(/^[0-9a-f]{40}$/),
});
/** Captured tree and full-permission manifest in NanoHost's private store. */
export type WorkspaceSnapshotPair = z.infer<typeof WorkspaceSnapshotPairSchema>;
/** A directory without files: the Git identities of an empty tree and of an empty list of permissions. */
export const EMPTY_DIRECTORY: WorkspaceSnapshotPair = {
  tree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  manifest: 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
};
/** Closed recovery vocabulary owned by Workspace Synchronization. */
export const WorkspaceCollectionRecoveryCauseSchema = z.enum([
  'accepted_base_unknown',
  'previous_head_mismatch',
  'snapshot_unavailable',
  'malformed_manifest',
  'unsafe_path',
  'metadata_unavailable',
  'tree_manifest_disagreement',
  'check_values_unavailable',
  'command_too_large',
  'candidate_too_large',
  'baseline_unstable',
  'baseline_mismatch',
  'baseline_source_unavailable',
]);
/**
 * The path of a file in the directory of the Worker in which the Host found a credential. The Host leaves
 * it out when the path itself has the credential, or when no present file has it.
 */
const CredentialHitFileSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^\P{Cc}+$/u);
/** The file that a `credential_hit` names, or null when it names none that a person can be shown. */
export function credentialHitFile(result: Readonly<Record<string, unknown>>): string | null {
  return CredentialHitFileSchema.nullable()
    .catch(null)
    .parse(result.file ?? null);
}

/** Compares both snapshot components; tree equality alone loses permission-only captures. */
export function sameWorkspaceSnapshot(
  left: WorkspaceSnapshotPair,
  right: WorkspaceSnapshotPair
): boolean {
  return left.tree === right.tree && left.manifest === right.manifest;
}

/** Closed collection failure propagated without converting it into an empty capture or apply conflict. */
export class WorkspaceCollectionError extends Error {
  /** Definite collection outcome; lost delivery is separately unknown. */
  public readonly outcome: 'recovery_required' | 'credential_hit' | 'effect_failed';
  /** Closed recovery distinction when the collection requires recovery. */
  public override readonly cause:
    | z.infer<typeof WorkspaceCollectionRecoveryCauseSchema>
    | undefined;
  public constructor(result: {
    outcome: 'recovery_required' | 'credential_hit' | 'effect_failed';
    cause?: unknown;
  }) {
    const cause =
      result.outcome === 'recovery_required'
        ? WorkspaceCollectionRecoveryCauseSchema.parse(result.cause)
        : undefined;
    super(`Workspace collection ${result.outcome}${cause ? `:${cause}` : ''}.`);
    this.name = 'WorkspaceCollectionError';
    this.outcome = result.outcome;
    this.cause = cause;
  }
}
