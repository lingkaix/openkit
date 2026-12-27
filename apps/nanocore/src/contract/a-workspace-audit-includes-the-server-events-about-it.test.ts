// openkit-test-platform: posix
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { placeVaultKey } from '../test-support/stored-credentials.js';

const MATERIAL = 'workspace-audit-server-event-material-50';
const BACKUP = 'wsbak_01a29bf6-0000-7000-8000-000000000050';
const OTHER_BACKUP = 'wsbak_01a29bf6-0000-7000-8000-000000000051';

interface Listed {
  readonly action: string;
  readonly resource: string | null;
  readonly workspaceId: string | null;
}

let core: Core;
let team: Awaited<ReturnType<typeof seedTeam>>;

beforeAll(async () => {
  team = await seedTeam();
  await placeVaultKey(team.dataRoot);
  core = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
});

afterAll(disposeCores);

/** Every audit event one admitted read returns. */
async function listed(
  operation: 'audit.server-list' | 'audit.workspace-list',
  person: Person,
  workspaceId?: string
): Promise<Listed[]> {
  const events: Listed[] = [];
  let cursor: string | undefined;
  do {
    const { auditEvents, nextCursor } = ok(
      await core.call(
        operation,
        {
          limit: 100,
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(cursor === undefined ? {} : { cursor }),
        },
        person.session
      )
    );
    events.push(...auditEvents);
    cursor = nextCursor ?? undefined;
  } while (cursor);
  return events;
}

describe('the audit list of a Workspace', () => {
  it('includes the server events about that Workspace, and no event of another or of the server', async () => {
    // A-POL-54. Credential and permission changes stay auditable (docs/core/evidence.md).
    const { workspaceId, administrator, owner, member, outsider } = team;
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId, backupId: BACKUP, purpose: 'backup' },
        administrator.session
      )
    );
    const { id: otherId } = ok(
      await core.call('workspace.create', { name: 'Other' }, outsider.session)
    ) as { id: string };
    ok(
      await core.call(
        'workspace.backup-capture',
        { workspaceId: otherId, backupId: OTHER_BACKUP, purpose: 'backup' },
        administrator.session
      )
    );
    const { referenceId } = ok(
      await core.call(
        'vault.secret-create',
        { workspaceId, secretKind: 'mcp-credential', material: MATERIAL },
        administrator.session
      )
    );
    ok(
      await core.call(
        'vault.grant-create',
        {
          workspaceId,
          referenceId,
          injectionPath: 'gateway-only',
          destination: 'https://tool.example.test',
        },
        administrator.session
      )
    );

    const server = await listed('audit.server-list', administrator);
    expect(server.some((event) => event.resource === `workspace-backup:${BACKUP}`)).toBe(true);

    const own = await listed('audit.workspace-list', owner, workspaceId);
    const raw = JSON.stringify(own);
    expect(own.some((event) => event.resource === `workspace-backup:${BACKUP}`)).toBe(true);
    expect(
      own.some(
        (event) => event.action === 'vault.workspace_create' && event.workspaceId === workspaceId
      )
    ).toBe(true);
    expect(
      own.some(
        (event) => event.action === 'vault.workspace_grant' && event.workspaceId === workspaceId
      )
    ).toBe(true);
    expect(raw).not.toContain(MATERIAL);
    expect(own.some((event) => event.action.startsWith('boot.'))).toBe(false);
    expect(
      own.some((event) => event.workspaceId !== null && event.workspaceId !== workspaceId)
    ).toBe(false);
    expect(own.some((event) => event.resource === `workspace-backup:${OTHER_BACKUP}`)).toBe(false);

    const asMember = await listed('audit.workspace-list', member, workspaceId);
    expect(asMember.some((event) => event.resource === `workspace-backup:${BACKUP}`)).toBe(true);
    expect(asMember.some((event) => event.resource === `workspace-backup:${OTHER_BACKUP}`)).toBe(
      false
    );

    const other = await listed('audit.workspace-list', outsider, otherId);
    expect(other.some((event) => event.resource === `workspace-backup:${OTHER_BACKUP}`)).toBe(true);
    expect(other.some((event) => event.resource === `workspace-backup:${BACKUP}`)).toBe(false);
    expect(other.some((event) => event.action === 'vault.workspace_create')).toBe(false);

    expect(
      (await core.call('audit.workspace-list', { workspaceId }, outsider.session)).status
    ).not.toBe(200);
    expect(
      (await core.call('audit.workspace-list', { workspaceId: otherId }, member.session)).status
    ).not.toBe(200);
    expect((await core.call('audit.server-list', {}, member.session)).status).toBe(403);
  });
});
