// openkit-test-platform: posix
// Anchors: A-KNW-15 in docs/core/knowledge.md. The accepted section "Knowledge Manager daily maintenance"
// in legacy:docs/specs/20260711-scheduler_recurring_event_triggers.md. A scheduled run is the same
// maintenance a person can ask for, at most once each UTC day, and a skip stays visible.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { pauseAgentWork } from '../test-support/agent-work-pause.js';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  type Caller,
  type Core,
  copyRoot,
  daysPastMidnight,
  disposeCores,
  ok,
  openSession,
  type Person,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';

const DAY_MS = 86_400_000;
const PAST_MIDNIGHT = daysPastMidnight();
const SCHEDULED = 'Knowledge Manager scheduled maintenance.';
const NO_AUTHORITY = 'Scheduled Workspace maintenance was skipped because there is no authority.';
const PAUSED = 'Scheduled Workspace maintenance was skipped because work is paused.';

let team: Awaited<ReturnType<typeof seedTeam>>;
let provider: ModelProvider;
/** A Token of the administrator that outlives the days of these cases. */
let administrator: Caller;

const maintenance = {
  enabled: false,
  schedule: { enabled: true },
  reviewRequiredPageIds: [] as string[],
};

interface Run {
  readonly id: string;
  readonly status: string;
  readonly triggerSource: { readonly summary: string | null } | null;
}

interface Day {
  readonly core: Core;
  readonly owner: Person;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function startDay(dataRoot: string, daysLater = 0): Promise<Day> {
  const core = await startCore({
    dataRoot,
    mode: 'server',
    identified: true,
    daysLater: PAST_MIDNIGHT + daysLater,
  });
  return { core, owner: await openSession(core, 'owner') };
}

async function setWorkspaceSchedule(
  core: Core,
  workspaceId: string,
  enabled: boolean
): Promise<void> {
  const workspaceKey = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const workspace = await readStandingConfig(core, team.administrator.session, workspaceKey);
  await applyStandingConfig(
    core,
    team.administrator.session,
    workspaceKey,
    {
      ...workspace.document,
      knowledgeMaintenance: {
        ...maintenance,
        schedule: { enabled },
      },
    },
    workspace,
    enabled
      ? 'Enable the daily knowledge maintenance schedule of this Workspace.'
      : 'Disable the daily knowledge maintenance schedule of this Workspace.'
  );
}

async function enableSchedule(core: Core): Promise<void> {
  await setWorkspaceSchedule(core, team.workspaceId, true);
  const userKey = {
    scopeKind: 'user' as const,
    ownerId: team.owner.userId,
    kind: 'user.preferences',
    instanceId: 'default',
  };
  const owner = await openSession(core, 'owner');
  const user = await readStandingConfig(core, team.administrator.session, userKey);
  await applyStandingConfig(
    core,
    owner.session,
    userKey,
    {
      ...(user.document ?? { schemaVersion: 1, workspaces: [] }),
      knowledgeMaintenance: maintenance,
    },
    user,
    'Enable the daily knowledge maintenance schedule of this person.'
  );
}

async function maintenanceThread(
  day: Day,
  workspaceId: string = team.workspaceId
): Promise<string | undefined> {
  const { items } = ok(await day.core.call('thread.list', { workspaceId }, day.owner.session));
  const found = items.filter(
    (item: { entryPath: string; name: string }) =>
      item.entryPath === 'knowledge-manager' && item.name === 'Knowledge maintenance'
  );
  return found.length === 1 ? found[0].id : undefined;
}

async function runsOf(day: Day, workspaceId: string = team.workspaceId): Promise<Run[]> {
  const threadId = await maintenanceThread(day, workspaceId);
  if (!threadId) return [];
  const { runs } = ok(
    await day.core.call(
      'thread.timeline',
      { workspaceId, threadId, view: 'runs' },
      day.owner.session
    )
  );
  return runs;
}

const scheduled = (runs: readonly Run[]) =>
  runs.filter((run) => run.triggerSource?.summary === SCHEDULED);

async function serverAudits(
  core: Core
): Promise<{ action: string; outcome: string; summary: string; actor: { kind: string } }[]> {
  const found: { action: string; outcome: string; summary: string; actor: { kind: string } }[] = [];
  let cursor: string | undefined;
  do {
    const page = ok(
      await core.call(
        'audit.server-list',
        { limit: 100, ...(cursor ? { cursor } : {}) },
        administrator
      )
    );
    found.push(...page.auditEvents);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return found;
}

async function workspaceAudits(day: Day) {
  const found: { action: string; summary: string; actor: { kind: string } }[] = [];
  let cursor: string | undefined;
  do {
    const page = ok(
      await day.core.call(
        'audit.workspace-list',
        { workspaceId: team.workspaceId, limit: 100, ...(cursor ? { cursor } : {}) },
        day.owner.session
      )
    );
    found.push(...page.auditEvents);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return found;
}

/** Waits until this many scheduled runs have settled, and no further run has started. */
async function untilScheduled(
  day: Day,
  count: number,
  workspaceId: string = team.workspaceId
): Promise<Run[]> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const runs = scheduled(await runsOf(day, workspaceId));
    const settled = runs.filter((run) => run.status === 'completed' || run.status === 'failed');
    if (runs.length > count || (settled.length >= count && runs.length === settled.length))
      return runs;
    if (Date.now() > deadline) {
      const audits = await serverAudits(day.core);
      const skipped = audits
        .filter((event) => event.action === 'knowledge.maintenance.schedule')
        .map((event) => event.summary);
      throw new Error(
        `Expected ${count} scheduled runs, saw ${runs.length}. Skips: ${JSON.stringify(skipped)}. ${day.core.output().slice(-1500)}`
      );
    }
    await sleep(250);
  }
}

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  const core = await startCore({ dataRoot: team.dataRoot, mode: 'server', identified: true });
  await configureModelProvider(core, team.administrator.session, provider);
  const { token } = ok(
    await core.call(
      'token.create',
      {
        scope: 'server-admin',
        ownerUserId: team.administrator.userId,
        expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
      },
      team.administrator.session
    )
  );
  administrator = { authorization: `Bearer ${token}` };
  await core.stop();
}, 240_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

it('asks for no maintenance while the daily schedule is off', async () => {
  provider.answer = () => ({
    toolCalls: [
      { name: 'knowledge_notebook_update', arguments: { summary: 'Nothing to change.' } },
    ],
  });
  const before = provider.requests.length;
  const root = await copyRoot(team.dataRoot);
  const setup = await startDay(root);
  // Enable a sibling control Workspace while leaving team.workspaceId disabled so a real scheduler pass is observed.
  const { id: controlWorkspaceId } = ok(
    await setup.core.call('workspace.create', { name: 'Scheduled control' }, setup.owner.session)
  );
  await setWorkspaceSchedule(setup.core, controlWorkspaceId, true);
  await setup.core.stop();

  const day = await startDay(root);
  try {
    const controlRuns = await untilScheduled(day, 1, controlWorkspaceId);
    expect(controlRuns).toHaveLength(1);
    expect(controlRuns[0]?.status).toBe('completed');
    expect(provider.requests).toHaveLength(before + 1);
    expect(await maintenanceThread(day, team.workspaceId)).toBeUndefined();
    expect(scheduled(await runsOf(day, team.workspaceId))).toEqual([]);
  } finally {
    await day.core.stop();
  }
}, 90_000);

it('maintains a Workspace once each UTC day, and skips any other User', async () => {
  provider.answer = () => ({
    toolCalls: [
      { name: 'knowledge_notebook_update', arguments: { summary: 'Nothing to change.' } },
    ],
  });
  const before = provider.requests.length;
  const root = await copyRoot(team.dataRoot);
  let day = await startDay(root);
  await enableSchedule(day.core);
  const first = await untilScheduled(day, 1);
  expect(first).toHaveLength(1);
  expect(first[0]?.status).toBe('completed');
  const threadId = await maintenanceThread(day);
  const turn = ok(
    await day.core.call(
      'turn.read',
      { workspaceId: team.workspaceId, threadId, turnId: first[0]?.id },
      day.owner.session
    )
  );
  expect(turn.internalExecution.knowledge).toMatchObject({
    purpose: 'maintenance',
    trigger: 'schedule',
    ownerScope: { kind: 'workspace', workspaceId: team.workspaceId },
  });
  expect(provider.requests).toHaveLength(before + 1);
  const skips = (await serverAudits(day.core)).filter(
    (event) => event.action === 'knowledge.maintenance.schedule'
  );
  expect(skips).toEqual([
    expect.objectContaining({
      outcome: 'denied',
      summary: 'Scheduled User maintenance was skipped because this User is not the local User.',
      actor: expect.objectContaining({ kind: 'system' }),
    }),
  ]);
  const admitted = (await workspaceAudits(day)).filter(
    (event) => event.action === 'knowledge.maintenance.admit' && event.summary === SCHEDULED
  );
  expect(admitted).toEqual([
    expect.objectContaining({
      actor: expect.objectContaining({ kind: 'system', id: 'knowledge-manager' }),
    }),
  ]);

  ok(
    await day.core.call(
      'knowledge.maintain',
      { workspaceId: team.workspaceId, instruction: 'A person asked.' },
      day.owner.session
    )
  );
  const personRuns = await runsOf(day);
  expect(scheduled(personRuns)).toHaveLength(1);
  expect(
    personRuns.filter((run) => run.triggerSource?.summary === 'Knowledge maintenance.')
  ).toHaveLength(1);
  const afterPerson = provider.requests.length;

  // Enable a sibling control Workspace before the same-day restart so a completed scheduler pass is observed without sleeping.
  const { id: sameDayControlId } = ok(
    await day.core.call('workspace.create', { name: 'Same-day control' }, day.owner.session)
  );
  await setWorkspaceSchedule(day.core, sameDayControlId, true);
  await day.core.stop();
  day = await startDay(day.core.dataRoot);
  const controlRuns = await untilScheduled(day, 1, sameDayControlId);
  expect(controlRuns).toHaveLength(1);
  expect(controlRuns[0]?.status).toBe('completed');
  expect(scheduled(await runsOf(day))).toHaveLength(1);
  expect(provider.requests).toHaveLength(afterPerson + 1);
  await setWorkspaceSchedule(day.core, sameDayControlId, false);
  const afterSameDay = provider.requests.length;

  await day.core.stop();
  day = await startDay(day.core.dataRoot, 1);
  const next = await untilScheduled(day, 2);
  expect(next).toHaveLength(2);
  expect(next.every((run) => run.status === 'completed')).toBe(true);
  expect(provider.requests).toHaveLength(afterSameDay + 1);

  const admin = await openSession(day.core, 'administrator');
  ok(await day.core.call('user.disable', { targetUserId: team.owner.userId }, admin.session));
  const held = provider.requests.length;
  await day.core.stop();
  const lostCore = await startCore({
    dataRoot: day.core.dataRoot,
    mode: 'server',
    identified: true,
    daysLater: PAST_MIDNIGHT + 2,
  });
  try {
    await expect
      .poll(
        async () =>
          (await serverAudits(lostCore)).filter(
            (event) =>
              event.action === 'knowledge.maintenance.schedule' && event.summary === NO_AUTHORITY
          ),
        { timeout: 30_000, interval: 250 }
      )
      .toEqual([
        expect.objectContaining({
          outcome: 'denied',
          actor: expect.objectContaining({ kind: 'system' }),
        }),
      ]);
    expect(provider.requests).toHaveLength(held);
  } finally {
    await lostCore.stop();
  }
}, 240_000);

it('records a pause and calls no model', async () => {
  provider.answer = () => ({
    toolCalls: [
      { name: 'knowledge_notebook_update', arguments: { summary: 'Nothing to change.' } },
    ],
  });
  const before = provider.requests.length;
  const root = await copyRoot(team.dataRoot);
  const setup = await startDay(root);
  await pauseAgentWork(setup.core, team.administrator, true);
  await enableSchedule(setup.core);
  await setup.core.stop();
  const { core } = await startDay(root);
  const deadline = Date.now() + 15_000;
  let paused = false;
  while (Date.now() < deadline) {
    expect(provider.requests).toHaveLength(before);
    const events = (await serverAudits(core)).filter((event) => event.summary === PAUSED);
    if (
      events.length === 1 &&
      events[0]?.outcome === 'failed' &&
      events[0].actor.kind === 'system'
    ) {
      paused = true;
      break;
    }
    await sleep(250);
  }
  expect(paused).toBe(true);
  expect(provider.requests).toHaveLength(before);
  await core.stop();
}, 120_000);

// A-KNW-15: one daily pass takes the next conversation batch and tells readers what still waits.
it('one daily pass learns the next batch and tells readers what still waits', async () => {
  const root = await copyRoot(team.dataRoot);
  const { workspaceId } = team;
  await arrangeConversationPolicy(root, team.administrator.userId);
  const { core, owner } = await startDay(root);
  const { id: threadId } = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Log', visibility: 'workspace' },
      owner.session
    )
  );
  for (const fact of ['Breakfast', 'Lunch']) {
    ok(
      await core.call(
        'thread.message-append',
        { workspaceId, threadId, text: fact + ' tea'.repeat(9000) },
        owner.session
      )
    );
  }
  // Install the recording provider before enabling the schedule so the first pass cannot race ahead of it.
  const learned: string[][] = [];
  provider.answer = (request) => {
    const text = JSON.stringify(request.body.messages);
    learned.push(['Breakfast', 'Lunch'].filter((fact) => text.includes(fact)));
    return {
      toolCalls: [
        { name: 'knowledge_notebook_update', arguments: { summary: 'Recorded the log.' } },
      ],
    };
  };
  await enableSchedule(core);
  await core.stop();
  const day = await startDay(root);
  try {
    await expect
      .poll(async () => {
        const id = await maintenanceThread(day);
        if (!id) return [];
        const { items } = ok(
          await day.core.call('thread.items', { workspaceId, threadId: id }, day.owner.session)
        );
        return items
          .filter(
            (item: { knowledgeMaintenanceResult?: unknown }) => item.knowledgeMaintenanceResult
          )
          .map((item: { summary: string }) => item.summary);
      })
      .toEqual([expect.stringMatching(/1 (?:conversation )?message.*wait/i), 'Recorded the log.']);
    expect(learned).toEqual([['Breakfast'], ['Lunch']]);
  } finally {
    await day.core.stop();
  }
}, 120_000);
