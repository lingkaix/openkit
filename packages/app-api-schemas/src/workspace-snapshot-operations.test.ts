import { allocateEntityId } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';
import * as schemas from './index.js';

const workspaceId = allocateEntityId('ws');
const backupId = allocateEntityId('wsbak');
const requestId = '63ce66ae-ec8b-4e58-a9db-38df9dd87947';
const selector = { workspaceId, backupId };
const operationIds = [
  'workspace.backup-capture',
  'workspace.backup-verify',
  'workspace.backup-download',
  'workspace.backup-restore',
  'workspace.backup-remove',
  'workspace.recovery-inspect',
  'workspace.recovery-finish',
  'workspace.recovery-abandon',
] as const;

describe('Workspace snapshot operation contract', () => {
  it('composes all eight snapshot handlers', () => {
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

  it('requires explicit acknowledgement and a request ID to restore a backup', () => {
    const definitions = schemas.WORKSPACE_SNAPSHOT_OPERATION_DEFINITIONS;
    const restore = { ...selector, requestId, acknowledgeLostSafety: false };
    expect(definitions['workspace.backup-restore'].inputSchema.parse(restore)).toEqual(restore);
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
});
