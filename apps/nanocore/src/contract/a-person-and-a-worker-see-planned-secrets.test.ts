// openkit-test-platform: posix
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allocateEntityId } from '@openkit/protocol';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  type Core,
  disposeCores,
  ok,
  type Person,
  stopCores,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  seedWorkers,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
  workerWithSecretAtWork,
} from '../test-support/worker-secret.js';

/*
 * A person and a Worker can see which stored secrets were planned for a Worker and what was
 * delivered, without a secret value anywhere. A Worker sees only its own launch. A person sees the
 * plans of a Workspace they may administer, and that read is an Audit event. An export carries the
 * plans and the receipts. Another launch or Workspace learns nothing, also not that a plan exists.
 */

const SECRET = 'value-of-the-planned-secret-31ab';
const OTHER_AGENT = 'agent_without_a_secret';
const PLAN = 'vault.injection-plan-list';
const RECEIPT = 'vault.injection-receipt-list';
const PLAN_TOOL = 'vault_injection-plan-list';
const RECEIPT_TOOL = 'vault_injection-receipt-list';
const INJECTION_FILES = [
  'records/vault-injection-plans.jsonl',
  'records/vault-injection-receipts.jsonl',
] as const;

let provider: ModelProvider;
let seed: WorkerSeed;
let secret: StoredSecret;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  secret = await storeSecret(seed, SECRET, 'runtime-file');
  const agents = join(seed.team.dataRoot, 'config', 'agents');
  const agent = JSON.parse(await readFile(join(agents, 'codex.agent.jsonc'), 'utf8'));
  const other = { ...agent, id: OTHER_AGENT, displayName: 'Worker without a secret' };
  await writeFile(join(agents, 'other.agent.jsonc'), JSON.stringify(other));
});

afterEach(stopCores);
afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

interface PlanItem {
  readonly planId: string;
  readonly grantId: string;
  readonly receiptId?: string;
  readonly launchId?: string;
}

interface ToolBody {
  readonly isError?: boolean;
  readonly structuredContent: {
    readonly items?: readonly PlanItem[];
    readonly workspaceId?: string;
  };
}

/** One running Core whose Worker already has the secret file, and has finished its Turn. */
async function withDelivery(): Promise<Core> {
  const { core, host, task, complete } = await workerWithSecretAtWork(seed, secret);
  complete();
  const { owner } = seed.team;
  expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
  return core;
}

async function listed(core: Core, operation: string): Promise<PlanItem[]> {
  const { workspaceId, administrator } = seed.team;
  return ok(await core.call(operation, { workspaceId }, administrator.session)).items;
}

async function auditEvents(core: Core): Promise<{ action: string; outcome: string }[]> {
  const { workspaceId, administrator } = seed.team;
  return ok(
    await core.call('audit.workspace-list', { workspaceId, limit: 200 }, administrator.session)
  ).auditEvents;
}

/** A person reads one list. The read itself is the Audit event. */
async function readList(core: Core, operation: string, person: Person): Promise<PlanItem[]> {
  const { workspaceId } = seed.team;
  const before = (await auditEvents(core)).filter((event) => event.action === operation);
  const seen = ok(await core.call(operation, { workspaceId }, person.session));
  expect(JSON.stringify(seen)).not.toContain(SECRET);
  const matching = (await auditEvents(core)).filter((event) => event.action === operation);
  expect(matching).toHaveLength(before.length + 1);
  expect(matching.every((event) => event.outcome === 'succeeded')).toBe(true);
  expect(JSON.stringify(matching)).not.toContain(SECRET);
  return seen.items;
}

async function injectionText(core: Core, exportId: string): Promise<string> {
  const hit = new Set<string>();
  const parts: string[] = [];
  for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !path.includes(exportId)) continue;
    const name = INJECTION_FILES.find((file) => path.endsWith(file));
    if (!name) continue;
    hit.add(name);
    parts.push(await readFile(path, 'utf8'));
  }
  expect([...hit].sort()).toEqual([...INJECTION_FILES].sort());
  return parts.join('\n');
}

async function asked(
  turn: WorkerTurn,
  name: string,
  input: Readonly<Record<string, unknown>> = {}
): Promise<ToolBody> {
  const reply = await turn.tool('openkit-generative', name, input);
  accepted(reply);
  return JSON.parse(reply.text).result;
}

function items(body: ToolBody): readonly PlanItem[] {
  return body.structuredContent.items ?? [];
}

async function startWith(
  core: Core,
  workspaceId: string,
  person: Person,
  agentId?: string
): Promise<WorkerTask> {
  const thread = ok(
    await core.call(
      'thread.create',
      { workspaceId, name: 'Work', visibility: 'workspace' },
      person.session
    )
  ).id as string;
  const input = {
    workspaceId,
    threadId: thread,
    input: 'Do the work.',
    ...(agentId ? { agentId } : {}),
  };
  const { turn } = ok(await core.call('task.start', input, person.session));
  return { workspaceId, threadId: thread, turnId: turn.id };
}

describe('who can see which secrets were planned', () => {
  it('shows a person the plans they may administer, and records that read', async () => {
    const core = await withDelivery();
    const { workspaceId, administrator, owner, member, outsider } = seed.team;
    const plans = await readList(core, PLAN, administrator);
    const receipts = await readList(core, RECEIPT, administrator);
    expect(plans).toHaveLength(1);
    expect(receipts).toHaveLength(1);
    expect(plans[0]).toMatchObject({ grantId: secret.grantId });
    expect(receipts[0]).toMatchObject({ planId: plans[0]?.planId, grantId: secret.grantId });
    for (const person of [owner, member]) {
      expect(await readList(core, PLAN, person)).toEqual(plans);
      expect(await readList(core, RECEIPT, person)).toEqual(receipts);
    }

    const empty = ok(await core.call('workspace.create', { name: 'Empty' }, owner.session)).id;
    for (const operation of [PLAN, RECEIPT]) {
      const hasPlan = await core.call(operation, { workspaceId }, outsider.session);
      const noPlan = await core.call(operation, { workspaceId: empty }, outsider.session);
      expect(hasPlan.status).toBe(403);
      expect(noPlan.status).toBe(hasPlan.status);
      expect(noPlan.body.code).toBe(hasPlan.body.code);
      expect(hasPlan.raw).not.toContain(plans[0]?.planId);
      expect(hasPlan.raw).not.toContain(receipts[0]?.receiptId);
      expect(hasPlan.raw).not.toContain(SECRET);
    }
  });

  it('puts the plan and the receipt in an export, and not the secret', async () => {
    const core = await withDelivery();
    const { workspaceId, administrator } = seed.team;
    const [plan] = await listed(core, PLAN);
    const [receipt] = await listed(core, RECEIPT);
    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    const text = await injectionText(core, exported.exportId);
    expect(text).toContain(plan?.planId);
    expect(text).toContain(receipt?.receiptId);
    expect(text).not.toContain(SECRET);
  });

  it('shows a Worker only its own launch, and not that another launch has a plan', async () => {
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, owner } = seed.team;
    const none = allocateEntityId('ws');
    const seen: {
      plans: ToolBody;
      receipts: ToolBody;
      probe?: { named: ToolBody; absent: ToolBody };
    }[] = [];
    let step = 0;
    host.worker = async (turn) => {
      await turn.start();
      const plans = await asked(turn, PLAN_TOOL);
      const receipts = await asked(turn, RECEIPT_TOOL);
      const probe =
        step === 2
          ? {
              named: await asked(turn, PLAN_TOOL, { workspaceId }),
              absent: await asked(turn, PLAN_TOOL, { workspaceId: none }),
            }
          : undefined;
      seen.push({ plans, receipts, ...(probe ? { probe } : {}) });
      step += 1;
      accepted(await turn.finish());
    };
    const finish = (task: WorkerTask) => endOfTask(core, host, task, owner);
    await finish(await startWith(core, workspaceId, owner));
    await finish(await startWith(core, workspaceId, owner, OTHER_AGENT));
    const otherId = ok(await core.call('workspace.create', { name: 'Other' }, owner.session)).id;
    await finish(await startWith(core, otherId, owner, OTHER_AGENT));

    const launchId = host.turns[0]?.lineage.launchId;
    const plans = await listed(core, PLAN);
    const receipts = await listed(core, RECEIPT);
    const ownReceipts = receipts.filter((item) => item.launchId === launchId);
    const ownPlanIds = new Set(ownReceipts.map((item) => item.planId));
    const [own, same, other] = seen;
    expect(own?.plans.isError).toBeUndefined();
    expect(
      items(own?.plans as ToolBody)
        .map((item) => item.planId)
        .sort()
    ).toEqual(
      plans
        .filter((item) => ownPlanIds.has(item.planId))
        .map((item) => item.planId)
        .sort()
    );
    expect(
      items(own?.receipts as ToolBody)
        .map((item) => item.receiptId)
        .sort()
    ).toEqual(ownReceipts.map((item) => item.receiptId).sort());
    expect(JSON.stringify(own)).not.toContain(SECRET);

    for (const quiet of [same, other]) {
      expect(quiet?.plans.isError).toBeUndefined();
      expect(quiet?.receipts.isError).toBeUndefined();
      expect(items(quiet?.plans as ToolBody)).toEqual([]);
      expect(items(quiet?.receipts as ToolBody)).toEqual([]);
      expect(JSON.stringify(quiet)).not.toContain(plans[0]?.planId);
      expect(JSON.stringify(quiet)).not.toContain(receipts[0]?.receiptId);
      expect(JSON.stringify(quiet)).not.toContain(SECRET);
    }
    expect(JSON.stringify(other?.probe?.named)).toBe(JSON.stringify(other?.probe?.absent));
    expect(JSON.stringify(other?.probe)).not.toContain(plans[0]?.planId);
    expect(JSON.stringify(other?.probe)).not.toContain(SECRET);
    expect(host.failure).toBeUndefined();
  });
});
