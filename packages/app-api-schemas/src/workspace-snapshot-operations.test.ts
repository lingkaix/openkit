import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import * as schemas from './index.js';

const workspaceId = allocateEntityId('ws');
const backupId = allocateEntityId('wsbak');
const requestId = '63ce66ae-ec8b-4e58-a9db-38df9dd87947';
const selector = { workspaceId, backupId };
const digest = `sha256:${'a'.repeat(64)}`;
const canonicalChoice = {
  scope: 'workspace' as const,
  workspaceId,
  backupId,
  sourceManifestDigest: digest,
  backupCapturedAt: '2026-12-20T10:00:00.000Z',
  targetGeneration: 1,
  targetRegistryRevision: 4,
  predecessorStatus: 'sound' as const,
  lossesDigest: digest,
  accessChangesDigest: digest,
  unknownsDigest: digest,
  resetsDigest: digest,
};
const operationIds = [
  'workspace.backup-capture',
  'workspace.backup-verify',
  'workspace.backup-download',
  'workspace.backup-restore-preview',
  'workspace.backup-restore',
  'workspace.backup-remove',
  'workspace.recovery-inspect',
  'workspace.recovery-finish',
  'workspace.recovery-abandon',
] as const;

describe('Workspace snapshot operation contract', () => {
  it('composes all nine snapshot handlers', () => {
    const definitions = schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
    expect(Object.keys(definitions).sort()).toEqual([...operationIds].sort());
    for (const id of operationIds) {
      expect(Object.hasOwn(schemas.OPERATION_DEFINITIONS, id)).toBe(true);
      expect(definitions[id].scope).toEqual({ kind: 'server' });
      expect(definitions[id].policyOperation).toBe('api.call');
      expect([...definitions[id].credentials].sort()).toEqual(
        ['local-user', 'user-session', 'deployment-administrator'].sort()
      );
    }
  });

  it('keeps bundle transfer binary and the remaining lifecycle definitions JSON', () => {
    const definitions = schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
    for (const id of operationIds) {
      expect(definitions[id].binding).toBe(
        id === 'workspace.backup-download' ? 'streaming' : 'json'
      );
    }
  });

  it('selects backup bytes by typed identities and refuses public filesystem selectors', () => {
    const input =
      schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-verify'].inputSchema;
    expect(input.parse(selector)).toEqual(selector);
    for (const invalid of [
      { ...selector, dataRoot: '/private/data' },
      { ...selector, bundleRoot: '/private/bundle' },
      { ...selector, backupId: '../bundle' },
      { ...selector, backupId: workspaceId },
      { ...selector, workspaceId: backupId },
    ]) {
      expect(input.safeParse(invalid).success).toBe(false);
    }
  });

  it('allows list-only or selected-backup preview and refuses acceptDamagedState without backupId', () => {
    const input =
      schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS['workspace.backup-restore-preview']
        .inputSchema;
    expect(input.parse({ workspaceId })).toEqual({ workspaceId });
    expect(input.parse(selector)).toEqual(selector);
    expect(input.parse({ ...selector, acceptDamagedState: digest })).toEqual({
      ...selector,
      acceptDamagedState: digest,
    });
    expect(input.safeParse({ workspaceId, acceptDamagedState: digest }).success).toBe(false);
  });

  it('requires confirmedChoice and rejects the retired bare acknowledgeLostSafety switch', () => {
    const definitions = schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
    const restore = { ...selector, requestId, confirmedChoice: canonicalChoice };
    expect(definitions['workspace.backup-restore'].inputSchema.parse(restore)).toEqual(restore);
    expect(
      definitions['workspace.backup-restore'].inputSchema.safeParse({
        ...restore,
        confirmedChoice: null,
      }).success
    ).toBe(false);
    // Bare boolean switch is retired and refused by strict schema.
    expect(
      definitions['workspace.backup-restore'].inputSchema.safeParse({
        ...selector,
        requestId,
        acknowledgeLostSafety: true,
      }).success
    ).toBe(false);
    expect(
      definitions['workspace.backup-restore'].inputSchema.safeParse({ ...selector, requestId })
        .success
    ).toBe(false);
    expect(
      definitions['workspace.backup-restore'].inputSchema.safeParse({
        ...restore,
        requestId: 'new',
      }).success
    ).toBe(false);
  });

  it('pins recovery-finish and recovery-abandon to exact attempt identity while allowing lookup on inspect', () => {
    const definitions = schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
    const exactAttempt = {
      kind: 'attempt' as const,
      restoreOriginalKey: `workspace-w7:${workspaceId}:usr_1:${requestId}`,
      w7Revision: 5,
    };
    const lookupAdmission = { kind: 'admission' as const, requestId };
    expect(
      definitions['workspace.recovery-inspect'].inputSchema.safeParse({
        workspaceId,
        selection: lookupAdmission,
      }).success
    ).toBe(true);
    expect(
      definitions['workspace.recovery-inspect'].inputSchema.safeParse({
        workspaceId,
        selection: exactAttempt,
      }).success
    ).toBe(true);
    for (const id of ['workspace.recovery-finish', 'workspace.recovery-abandon'] as const) {
      expect(
        definitions[id].inputSchema.safeParse({ workspaceId, selection: exactAttempt }).success
      ).toBe(true);
      expect(
        definitions[id].inputSchema.safeParse({ workspaceId, selection: lookupAdmission }).success
      ).toBe(false);
    }
  });
});
