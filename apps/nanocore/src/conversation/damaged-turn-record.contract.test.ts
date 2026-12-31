// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { arrangeConversationPolicy } from '../test-support/conversation-policy.js';
import {
  applyStandingConfig,
  copyRoot,
  disposeCores,
  ok,
  readStandingConfig,
  seedTeam,
  startCore,
} from '../test-support/core-process.js';
import { breakTurnRecordJson, removeTurnRow } from '../test-support/damaged-turn-record.js';
import {
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../test-support/model-provider-stub.js';
import {
  openWorkers,
  seedWorkers,
  WORKER_AGENT,
  type WorkerSeed,
} from '../test-support/outside-host.js';

/*
 * A damaged Turn record tells the caller that recovery is required (A-PRT-106).
 * The public operations are conversation.submit, turn.read and conversation.navigation.
 */

const ASSISTANT = 'internal-role:assistant';
const NEW_TASK = 'new-task-worker';
const RECOVERY = { status: 409, body: { code: 'recovery_required' } };

let provider: ModelProvider;
let team: Awaited<ReturnType<typeof seedTeam>>;
let workers: WorkerSeed;

beforeAll(async () => {
  team = await seedTeam();
  provider = await startModelProvider();
  provider.answer = () => ({ text: 'Forty-two.' });
  const setup = await startCore({ dataRoot: team.dataRoot, mode: 'server' });
  await configureModelProvider(setup, team.administrator.session, provider);
  await setup.stop();
  await arrangeConversationPolicy(team.dataRoot, team.administrator.userId);
  workers = await seedWorkers(provider);
  const { dataRoot, administrator, workspaceId } = workers.team;
  await arrangeConversationPolicy(dataRoot, administrator.userId);
  const workerSetup = await startCore({ dataRoot, mode: 'server' });
  const key = {
    scopeKind: 'workspace' as const,
    ownerId: workspaceId,
    kind: 'workspace.settings',
    instanceId: 'default',
  };
  const current = await readStandingConfig(workerSetup, administrator.session, key);
  await applyStandingConfig(
    workerSetup,
    administrator.session,
    key,
    { ...current.document, defaultAgentId: WORKER_AGENT },
    current,
    'Set the Workspace default Worker Agent.'
  );
  await workerSetup.stop();
});

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function openAssistant() {
  const dataRoot = await copyRoot(team.dataRoot);
  const core = await startCore({ dataRoot, mode: 'server' });
  const { workspaceId, owner } = team;
  const threadId = ok(
    await core.call('thread.create', { workspaceId, name: 'Talk' }, owner.session)
  ).id as string;
  const submit = (input: object, requestId: string = randomUUID()) =>
    core.call(
      'conversation.submit',
      { workspaceId, threadId, targetRef: ASSISTANT, ...input },
      owner.session,
      requestId
    );
  return { core, workspaceId, threadId, owner, submit };
}

describe('a damaged Turn record', () => {
  it('answers recovery_required when the Turn JSON cannot be read', async () => {
    // A-PRT-106
    const { core, workspaceId, threadId, owner, submit } = await openAssistant();
    const requestId = randomUUID();
    const input = { input: 'What is the number?' };
    const first = ok(await submit(input, requestId));
    const turnId = first.turn.id as string;
    await core.stop();
    await breakTurnRecordJson(core.dataRoot, workspaceId, turnId);

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    const ask = (operation: string, body: object, id?: string) =>
      next.call(operation, { workspaceId, ...body }, owner.session, id);
    // A new message reads the Thread place, which used to json_extract the Turn before History.
    expect(
      await ask('conversation.submit', { threadId, targetRef: ASSISTANT, input: 'And now?' })
    ).toMatchObject(RECOVERY);
    expect(await ask('turn.read', { threadId, turnId })).toMatchObject(RECOVERY);
    expect(await ask('conversation.navigation', {})).toMatchObject(RECOVERY);
    await next.stop();
  });

  it('answers recovery_required when a receipt names a Turn that is gone', async () => {
    // A-PRT-106
    const { core, workspaceId, threadId, owner, submit } = await openAssistant();
    const requestId = randomUUID();
    const input = { input: 'Keep the receipt.' };
    const turnId = ok(await submit(input, requestId)).turn.id as string;
    await core.stop();
    removeTurnRow(core.dataRoot, workspaceId, turnId);

    const next = await startCore({ dataRoot: core.dataRoot, mode: 'server' });
    expect(
      await next.call(
        'conversation.submit',
        { workspaceId, threadId, targetRef: ASSISTANT, ...input },
        owner.session,
        requestId
      )
    ).toMatchObject(RECOVERY);
    expect(
      await next.call('turn.read', { workspaceId, threadId, turnId }, owner.session)
    ).toMatchObject({ status: 404, body: { code: 'not_found' } });
    await next.stop();
  });
});

describe('a damaged Worker Turn record', () => {
  it('answers recovery_required when a receipt names a Turn that is gone', async () => {
    // A-PRT-106
    const { core, host } = await openWorkers(workers);
    const { workspaceId, owner } = workers.team;
    const threadId = ok(
      await core.call('thread.create', { workspaceId, name: 'Work' }, owner.session)
    ).id as string;
    const requestId = randomUUID();
    const input = { input: 'Do the work.', targetRef: NEW_TASK, fileHandoffConfirmed: true };
    const accepted = await core.call(
      'conversation.submit',
      { workspaceId, threadId, ...input },
      owner.session,
      requestId
    );
    expect(accepted.status).toBeLessThan(300);
    const turnId = accepted.body.turn.id as string;
    await host.disconnect();
    await core.stop();
    removeTurnRow(core.dataRoot, workspaceId, turnId);

    const next = await startCore({
      dataRoot: core.dataRoot,
      mode: 'server',
      identified: true,
    });
    await host.connect();
    expect(
      await next.call(
        'conversation.submit',
        { workspaceId, threadId, ...input },
        owner.session,
        requestId
      )
    ).toMatchObject(RECOVERY);
    await next.stop();
  });
});
