import { describe, expect, it } from 'vitest';
import {
  sameWorkspaceSnapshot,
  WorkspaceCollectionError,
  WorkspaceCollectionRecoveryCauseSchema,
} from './workspace-collect-wire.js';

const EXPECTED_RECOVERY_CAUSES = [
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
] as const;

const pair = { tree: '1'.repeat(40), manifest: '2'.repeat(40) };
const other = { tree: '3'.repeat(40), manifest: '4'.repeat(40) };
describe('workspace collection closed wire', () => {
  it('retains closed failure distinctions and refuses an unknown recovery cause', () => {
    expect(WorkspaceCollectionRecoveryCauseSchema.options).toEqual(EXPECTED_RECOVERY_CAUSES);
    for (const cause of EXPECTED_RECOVERY_CAUSES) {
      const error = new WorkspaceCollectionError({ outcome: 'recovery_required', cause });
      expect(error.outcome).toBe('recovery_required');
      expect(error.cause).toBe(cause);
    }
    for (const outcome of ['credential_hit', 'effect_failed'] as const) {
      expect(new WorkspaceCollectionError({ outcome }).outcome).toBe(outcome);
      expect(new WorkspaceCollectionError({ outcome }).cause).toBeUndefined();
    }
    expect(
      () => new WorkspaceCollectionError({ outcome: 'recovery_required', cause: 'future' })
    ).toThrow();
  });
  it('distinguishes snapshots with the same tree and different permissions', () => {
    expect(sameWorkspaceSnapshot(pair, { ...pair, manifest: other.manifest })).toBe(false);
  });
});
