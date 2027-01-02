// openkit-test-platform: posix
// Anchors: A-KNW-15 in docs/core/knowledge.md. The accepted section "Knowledge Manager daily maintenance"
// in legacy:docs/specs/20260711-scheduler_recurring_event_triggers.md. A failed dependency is a
// visible skip, an independent enabled scope still runs, and a failed read does not consume the day.
import { allocateEntityId } from '@openkit/protocol';
import { afterEach, expect, it, vi } from 'vitest';
import type { CoreServices } from '../composition/core-module.js';
import type { GatewayModule } from '../composition/gateway.js';
import { workspaceSettingsFixture } from '../test-support/runtime-config.js';

const audits: { outcome: string; summary: string; resource: string }[] = [];
const listWorkspaces = vi.fn();
const readAuthority = vi.fn();
const invoke = vi.fn();

vi.mock('../audit-events.js', () => ({
  recordServerAuditEvent: async (
    _dataRoot: string,
    event: { outcome: string; summary: string; resource: string }
  ) => {
    audits.push({ outcome: event.outcome, summary: event.summary, resource: event.resource });
  },
}));

vi.mock('../storage/workspace-target.js', () => ({
  activeWorkspaceTargets: (...args: unknown[]) => listWorkspaces(...args),
}));

vi.mock('../auth/identity-storage.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../auth/identity-storage.js')>();
  return {
    ...original,
    readCoreAuthorityOffMain: (...args: unknown[]) => readAuthority(...args),
  };
});

const { createDailyKnowledgeMaintenance } = await import('./daily-maintenance.js');

const WORKSPACE_ID = allocateEntityId('ws');
const USER_ID = 'user_daily';

function snapshot(options: {
  readonly workspace?: boolean;
  readonly user?: boolean;
  readonly server?: boolean;
}) {
  return {
    ...(options.workspace
      ? workspaceSettingsFixture(WORKSPACE_ID, 'Daily', {
          knowledgeMaintenance: {
            enabled: false,
            schedule: { enabled: true },
            reviewRequiredPageIds: [],
          },
        })
      : { workspaceConfigs: [] }),
    userConfigs: options.user
      ? [{ userId: USER_ID, config: { knowledgeMaintenance: { schedule: { enabled: true } } } }]
      : [],
    openKitConfig: {
      knowledgeMaintenance: { schedule: { enabled: options.server === true } },
    },
  };
}

function authority(users: Record<string, { active: boolean; kind: string | null }> = {}) {
  return {
    visibleWorkspaces: [],
    authority: { users },
  };
}

async function runPass(current: ReturnType<typeof snapshot>): Promise<void> {
  const shutdown = new AbortController();
  const services = {
    dataRoot: '/tmp/daily-maintenance-test',
    mode: 'server',
    runtimeConfig: { current: () => current },
    shutdown: shutdown.signal,
    invoke,
    admission: { readers: {} },
  } as unknown as CoreServices;
  const daily = createDailyKnowledgeMaintenance(services, {} as GatewayModule);
  daily.scan();
  await daily.stop();
}

afterEach(() => {
  audits.length = 0;
  listWorkspaces.mockReset();
  readAuthority.mockReset();
  invoke.mockReset();
});

it('audits a Server skip when no administrator is eligible, without listing Workspaces', async () => {
  readAuthority.mockResolvedValue(authority());
  await runPass(snapshot({ server: true }));
  expect(listWorkspaces).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(audits).toEqual([
    {
      outcome: 'denied',
      summary: 'Scheduled Server maintenance was skipped because there is no authority.',
      resource: 'server',
    },
  ]);
});

it('keeps Server maintenance eligible when the Workspace list cannot be read', async () => {
  listWorkspaces.mockRejectedValue(new Error('workspace list unavailable'));
  readAuthority.mockResolvedValue(authority());
  await runPass(snapshot({ workspace: true, server: true }));
  expect(readAuthority).toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(audits).toEqual([
    {
      outcome: 'failed',
      summary:
        'Scheduled Workspace maintenance was skipped because the Workspace list could not be read.',
      resource: `workspace:${WORKSPACE_ID}`,
    },
    {
      outcome: 'denied',
      summary: 'Scheduled Server maintenance was skipped because there is no authority.',
      resource: 'server',
    },
  ]);

  // With an eligible server administrator present, Server maintenance is still enqueued and proceeds past authority selection even though the Workspace list failed.
  audits.length = 0;
  readAuthority.mockResolvedValue(
    authority({
      [USER_ID]: {
        active: true,
        kind: 'human',
        ownedServerAdminTokens: [
          {
            tokenId: 'tok_daily_admin',
            scope: 'server-admin',
            status: 'active',
            expiresAt: '2099-01-01T00:00:00.000Z',
            rotatedGraceExpiresAt: null,
          },
        ],
      } as never,
    })
  );
  await runPass(snapshot({ workspace: true, server: true }));
  expect(audits).toEqual([
    {
      outcome: 'failed',
      summary:
        'Scheduled Workspace maintenance was skipped because the Workspace list could not be read.',
      resource: `workspace:${WORKSPACE_ID}`,
    },
    {
      outcome: 'failed',
      summary: 'Scheduled Server maintenance was skipped because the history could not be read.',
      resource: 'server',
    },
  ]);
});

it('audits each known enabled notebook when authority cannot be read', async () => {
  listWorkspaces.mockResolvedValue([{ dbKey: `workspace:${WORKSPACE_ID}` }]);
  readAuthority.mockRejectedValue(new Error('authority unavailable'));
  await runPass(snapshot({ workspace: true, user: true, server: true }));
  expect(invoke).not.toHaveBeenCalled();
  expect(audits).toEqual([
    {
      outcome: 'failed',
      summary:
        'Scheduled Workspace maintenance was skipped because the authority could not be read.',
      resource: `workspace:${WORKSPACE_ID}`,
    },
    {
      outcome: 'failed',
      summary: 'Scheduled User maintenance was skipped because the authority could not be read.',
      resource: `user:${USER_ID}`,
    },
    {
      outcome: 'failed',
      summary: 'Scheduled Server maintenance was skipped because the authority could not be read.',
      resource: 'server',
    },
  ]);
});
