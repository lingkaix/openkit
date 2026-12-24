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
  startCore,
  stopCores,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  accepted,
  endOfTask,
  seedWorkers,
  startTask,
  type WorkerSeed,
  type WorkerTask,
  type WorkerTurn,
} from '../test-support/outside-host.js';
import {
  openWorkersWithSecret,
  type StoredSecret,
  storeSecret,
  withdrawSecret,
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
const PATIENCE = { timeout: 45_000, interval: 100 };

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

interface InventoryEntry {
  readonly path: string;
  readonly bytes: number;
}

function inventoryOf(text: string): InventoryEntry[] {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || !('contentInventory' in parsed))
    throw new Error('Export manifest has no inventory.');
  const { contentInventory } = parsed;
  if (!Array.isArray(contentInventory)) throw new Error('Export inventory is not a list.');
  return contentInventory.flatMap((entry): InventoryEntry[] => {
    if (typeof entry !== 'object' || entry === null) return [];
    if (!('path' in entry) || !('bytes' in entry)) return [];
    const { path, bytes } = entry;
    if (typeof path !== 'string' || typeof bytes !== 'number') return [];
    return [{ path, bytes }];
  });
}

interface InjectionLine {
  readonly planId?: string;
  readonly status?: string;
  readonly receiptId?: string;
  readonly revocationStatus?: string;
}

function field(entry: object, key: string): string | undefined {
  const value: unknown = Object.getOwnPropertyDescriptor(entry, key)?.value;
  return typeof value === 'string' ? value : undefined;
}

/** One object per line of an injection file. A missing field stays absent. */
function linesOf(text: string): InjectionLine[] {
  return text.split('\n').flatMap((line): InjectionLine[] => {
    if (line.length === 0) return [];
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null) return [];
    return [
      {
        planId: field(parsed, 'planId'),
        status: field(parsed, 'status'),
        receiptId: field(parsed, 'receiptId'),
        revocationStatus: field(parsed, 'revocationStatus'),
      },
    ];
  });
}

/** The two injection files, and the inventory that names them. */
async function injectionExport(
  core: Core,
  exportId: string
): Promise<{ plans: string; receipts: string; inventory: InventoryEntry[] }> {
  let plans: string | undefined;
  let receipts: string | undefined;
  let manifest: string | undefined;
  for (const entry of await readdir(core.dataRoot, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !path.includes(exportId)) continue;
    if (entry.name === 'openkit-workspace-export.json') manifest = await readFile(path, 'utf8');
    if (path.endsWith(INJECTION_FILES[0])) plans = await readFile(path, 'utf8');
    if (path.endsWith(INJECTION_FILES[1])) receipts = await readFile(path, 'utf8');
  }
  expect(plans).toBeDefined();
  expect(receipts).toBeDefined();
  expect(manifest).toBeDefined();
  return {
    plans: plans ?? '',
    receipts: receipts ?? '',
    inventory: inventoryOf(manifest ?? ''),
  };
}

async function injectionText(core: Core, exportId: string): Promise<string> {
  const { plans, receipts } = await injectionExport(core, exportId);
  return `${plans}\n${receipts}`;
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

  it('writes both injection files when the Workspace has no plan', async () => {
    const { dataRoot, administrator, owner } = seed.team;
    const core = await startCore({ dataRoot, mode: 'server', identified: true });
    const workspaceId = ok(await core.call('workspace.create', { name: 'Empty' }, owner.session))
      .id as string;
    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    const { plans, receipts, inventory } = await injectionExport(core, exported.exportId);
    expect(plans).toBe('');
    expect(receipts).toBe('');
    expect(
      inventory.filter((entry) => INJECTION_FILES.some((file) => file === entry.path))
    ).toEqual([
      { path: INJECTION_FILES[0], bytes: 0 },
      { path: INJECTION_FILES[1], bytes: 0 },
    ]);
  });

  it('writes an empty receipts file when a plan has no receipt', async () => {
    const { core, host } = await openWorkersWithSecret(seed, secret);
    const { workspaceId, administrator, owner } = seed.team;
    host.provesSecretFiles = false;
    const task = await startTask(core, workspaceId, owner);
    await expect.poll(async () => (await listed(core, PLAN)).length, PATIENCE).toBe(1);
    const [plan] = await listed(core, PLAN);
    ok(await withdrawSecret(core, seed, secret, 'vault.grant-revoke'));
    expect((await endOfTask(core, host, task, owner)).status).toBe('interrupted');
    expect(await listed(core, RECEIPT)).toEqual([]);
    const exported = ok(
      await core.call('workspace.export', { workspaceId }, administrator.session)
    );
    const { plans, receipts, inventory } = await injectionExport(core, exported.exportId);
    expect(plans).toContain(plan?.planId);
    expect(receipts).toBe('');
    expect(inventory.find((entry) => entry.path === INJECTION_FILES[1])).toMatchObject({
      bytes: 0,
    });
    expect(plans).not.toContain(SECRET);
  });

  it('puts a row that was written after an export into the next one', async () => {
    const { core, host, task, complete } = await workerWithSecretAtWork(seed, secret);
    complete();
    const { workspaceId, administrator, owner } = seed.team;
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    const earlier = await listed(core, RECEIPT);
    const first = ok(await core.call('workspace.export', { workspaceId }, administrator.session));
    const firstText = await injectionText(core, first.exportId);
    host.worker = async (turn) => {
      await turn.start();
      accepted(await turn.finish());
    };
    const again = await startTask(core, workspaceId, owner);
    expect(await endOfTask(core, host, again, owner)).toMatchObject({ status: 'completed' });
    const later = (await listed(core, RECEIPT)).filter(
      (item) => !earlier.some((before) => before.receiptId === item.receiptId)
    );
    expect(later.length).toBeGreaterThan(0);
    const second = ok(await core.call('workspace.export', { workspaceId }, administrator.session));
    const secondText = await injectionText(core, second.exportId);
    for (const receipt of later) {
      expect(firstText).not.toContain(receipt.receiptId);
      expect(secondText).toContain(receipt.receiptId);
    }
    expect(secondText).not.toContain(SECRET);
  });

  it('keeps a plan with its receipt when the grant is withdrawn during the export', async () => {
    const { core, host, task, complete } = await workerWithSecretAtWork(seed, secret);
    complete();
    const { workspaceId, administrator, owner } = seed.team;
    expect(await endOfTask(core, host, task, owner)).toMatchObject({ status: 'completed' });
    const pending = core.call('workspace.export', { workspaceId }, administrator.session);
    ok(await withdrawSecret(core, seed, secret, 'vault.grant-revoke'));
    const reply = await pending;
    if (reply.status === 409) expect(reply.body.code).toBe('conflict');
    else expect(reply.status).toBe(200);
    const again = ok(await core.call('workspace.export', { workspaceId }, administrator.session));
    const { plans, receipts } = await injectionExport(core, again.exportId);
    const planRows = linesOf(plans);
    const receiptRows = linesOf(receipts);
    expect(planRows.length).toBeGreaterThan(0);
    expect(receiptRows.length).toBeGreaterThan(0);
    for (const receipt of receiptRows) {
      const plan = planRows.find((item) => item.planId === receipt.planId);
      expect(plan?.status).toBe('revoked');
      expect(receipt.revocationStatus).not.toBe('active');
    }
    expect(`${plans}\n${receipts}`).not.toContain(SECRET);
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
