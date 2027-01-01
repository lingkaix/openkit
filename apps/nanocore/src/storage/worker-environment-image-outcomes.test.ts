import { randomUUID } from 'node:crypto';
import { AgentConfigV2Schema } from '@openkit/config-schema';
import { allocateEntityId } from '@openkit/protocol';
import type { HostObjectStatus } from '@openkit/worker-protocol';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeploymentAdminRequiredError } from '../auth/access-token-store.js';
import { agentKindDescriptor } from '../config/config-kind-descriptors.js';
import { workspaceHistory } from '../history/work-history.js';
import { endTurn } from '../history/work-history-writes.js';
import {
  answeringHost,
  closeImageHosts,
  connectedHost,
  type ImageStep,
  noAnswer,
} from '../hosts/test-support/image-host.js';
import { WORKSPACE_ACCESS_DENIED } from '../operation-error.js';
import { buildTurnImageObjectInput } from '../runtime/nanohost-image-journal.js';
import { createWorkerEnvironmentRuntimeEffects } from '../runtime/worker-environment-runtime-effects.js';
import { recordTurnInterruption } from '../turns/turn-commands.js';
import {
  imagePreparationFailed,
  imagePreparationInterrupted,
} from '../turns/turn-error-presentation.js';
import { WorkerEnvironmentOperationError } from '../worker-environments/worker-environment-operations.js';
import { createWorkerEnvironmentPreparation } from '../worker-environments/worker-environment-preparation.js';
import { ControlStoreBusyError } from './control-store-errors.js';
import { getCoreStorageClient } from './core-write-entry.js';
import { coreDbPath } from './fs-layout.js';
import { CORE_CALLER } from './storage-caller.js';
import {
  closeWorkerEnvironmentFixtures,
  sampleAgentManifestJson,
  setupAdminFixture,
} from './test-support/worker-environment-fixture.js';

/*
 * How the preparation of an image ends when storage is slow, the time for the Host runs out, Core
 * starts again or the person stops it (A-FLT-39, A-FLT-57, A-FLT-59, A-PRT-115). A read without an
 * answer decides nothing. The order is: the person stops it, then what the Host refused in time, then
 * the end of the time.
 */

/** The time that the Host has for the lookup and the inspection together. */
const ALLOWED_MS = 300_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What is stored of one request to the Host, read beside Core. */
function storedRequest(dataRoot: string, id: string) {
  const db = new Database(coreDbPath(dataRoot), { readonly: true });
  try {
    const row = db
      .prepare(
        'SELECT want, settled_at, last_status_json FROM host_desired_objects WHERE object_id = ?'
      )
      .get(id) as
      | { want: string; settled_at: string | null; last_status_json: string | null }
      | undefined;
    return (
      row && {
        want: row.want,
        settledAt: row.settled_at,
        lastStatus: JSON.parse(row.last_status_json ?? 'null') as HostObjectStatus | null,
      }
    );
  } finally {
    db.close();
  }
}

/** Makes every request to the Host this much older, as when that time went by. */
function passRequestTime(dataRoot: string, ms: number) {
  const db = new Database(coreDbPath(dataRoot));
  const earlier = (column: string) =>
    `${column} = strftime('%Y-%m-%dT%H:%M:%fZ', ${column}, '-${ms / 1000} seconds')`;
  try {
    db.pragma('busy_timeout = 5000');
    const times = ['created_at', 'updated_at', 'settled_at'].map(earlier).join(', ');
    db.exec(`UPDATE host_desired_objects SET ${times}`); // write-time-exception: elapsed time
  } finally {
    db.close();
  }
}

const cleanUps: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanUp of cleanUps.splice(0)) await cleanUp();
  vi.restoreAllMocks();
  await closeWorkerEnvironmentFixtures();
  await closeImageHosts();
});

/** The agent that gets the new Worker environment, as Core has it now. */
function selectedAgent() {
  const { extensions: _extensions, ...manifest } = JSON.parse(sampleAgentManifestJson());
  const id = 'agent_codex_host';
  const { document } = agentKindDescriptor.parseDocument(
    AgentConfigV2Schema.parse({ ...manifest, id, schemaVersion: 2 }),
    { scopeKind: 'server', ownerId: 'server', kind: 'agent', instanceId: id }
  );
  return {
    agentId: id,
    readSet: {
      expectedRevision: `sha256:${'4'.repeat(64)}`,
      targetGeneration: `sha256:${'f'.repeat(64)}`,
      dependencies: [],
    },
    documentDigest: agentKindDescriptor.computeDocumentDigest(document),
    document,
    text: agentKindDescriptor.formatExportText(document),
  };
}

const checks = [
  'first administrator check',
  'affected storage check',
  'second administrator check',
] as const;
type Check = (typeof checks)[number] | 'agent read';
type Authority = 'administrator' | 'no administrator' | 'signed out';

/**
 * One preparation over the real image effects and the real object exchange. The Host is a stand-in at
 * the wire. It answers what `holds` does not name.
 */
async function preparing(holds?: ImageStep, replace = false) {
  const image = await connectedHost();
  const host = answeringHost(image);
  host.holds = holds;
  const env = await setupAdminFixture();
  const { actor, caller, fixture, adminThreadId: threadId } = env;
  const agent = selectedAgent();
  /** Says which configuration of the agent is in use now. */
  const selected = { agent };
  const storageRef = allocateEntityId('wst');
  // A-PRT-116. All three checks refer to the same person and the same sign-in.
  const person = {
    state: 'administrator' as Authority,
    before: (_check: Check): void => {},
    cannotRead: false,
    unanswered: 0,
  };
  let firstCheck = true;

  /** What storage does with the requests to the Host. `failed` counts what got no answer. */
  const storage = {
    failed: 0,
    refusesRead: (): boolean => false,
    afterRead: (_answer: string): void => {},
    refusesRequest: (_request: string): boolean => false,
    refusal: (): Error => noAnswer(),
  };
  const client = getCoreStorageClient(image.dataRoot);
  const read = client.read.bind(client);
  vi.spyOn(client, 'read').mockImplementation((async (...input: Parameters<typeof read>) => {
    if (input[1].op !== 'hosts.desired-objects.get') return read(...input);
    if (storage.refusesRead()) {
      storage.failed += 1;
      throw noAnswer();
    }
    const answer = await read(...input);
    storage.afterRead(JSON.stringify(answer) ?? '');
    return answer;
  }) as typeof client.read);
  const write = client.write.bind(client);
  vi.spyOn(client, 'write').mockImplementation((async (...input: Parameters<typeof write>) => {
    if (
      input[1].op === 'hosts.desired-objects.mutate' &&
      storage.refusesRequest(JSON.stringify(input[2]))
    ) {
      storage.failed += 1;
      throw storage.refusal();
    }
    return write(...input);
  }) as typeof client.write);

  let core = new AbortController();
  const start = () => {
    core = new AbortController();
    const shutdown = core.signal;
    const { exchange } = image;
    return createWorkerEnvironmentPreparation({
      dataRoot: fixture.dataRoot,
      shutdown,
      imageObjects: {
        waitForReady: async () => {},
        read: (objectId) => exchange.readImageObjectStatus(objectId),
        describe: (operation, declared) => {
          if (declared.kind !== 'reference') throw new Error('Unexpected build.');
          return buildTurnImageObjectInput(operation, { imageReference: declared.ref });
        },
        admit: async ({ authorize, ...request }) => {
          if (!(await authorize())) throw new Error('Worker image authorization changed.');
          await exchange.admitImageObject(request);
        },
        ...{
          withdraw: ({ objectId, targetId }: { objectId: string; targetId: string }) =>
            exchange.withdrawImageObject(objectId, targetId),
        },
        result: ({ objectId, targetId }) =>
          exchange.waitForImageObject({
            ...{ objectId, targetId, requireDurableSettlement: true, observeHostLoss: true },
            signal: shutdown,
          }),
      },
      requireCurrentAdministrator: async () => {
        person.before(firstCheck ? 'first administrator check' : 'second administrator check');
        firstCheck = false;
        if (person.state !== 'administrator') throw new DeploymentAdminRequiredError();
      },
      resumeActor: async () => {
        if (person.cannotRead && person.state !== 'administrator') {
          person.unanswered++;
          throw noAnswer();
        }
        if (person.state === 'signed out') return null;
        if (person.state === 'no administrator') throw new DeploymentAdminRequiredError();
        firstCheck = true;
        return { actor, caller };
      },
      resolvePersonalWorkspaceId: async () => fixture.workspaceId,
      deriveAffectedStorage: async ({ replaceNow }) => {
        if (!replaceNow) return [];
        person.before('affected storage check');
        if (person.state !== 'administrator') {
          throw new WorkerEnvironmentOperationError(
            WORKSPACE_ACCESS_DENIED.code,
            WORKSPACE_ACCESS_DENIED.message
          );
        }
        return [{ storageRef, expectedRevision: 1 }];
      },
      readSelectedAgentConfig: async () => {
        person.before('agent read');
        return selected.agent;
      },
      runtimeEffects: createWorkerEnvironmentRuntimeEffects({ objectExchange: exchange }),
    });
  };
  let preparation = start();
  const startAgain = async (after: number, meanwhile = () => {}) => {
    core.abort();
    await pause(50);
    meanwhile();
    passRequestTime(image.dataRoot, after);
    preparation = start();
    await preparation.resumePendingInWorkspaces([fixture.workspaceId]);
  };

  let hostRuns = true;
  const work = (async () => {
    while (hostRuns) {
      await host.exchange();
      await pause(5);
    }
  })();
  cleanUps.push(async () => {
    core.abort();
    hostRuns = false;
    await work;
    await pause(50);
  });

  const requestId = randomUUID();
  const { workspaceId, turnId } = await preparation.accept(
    { actor, caller },
    {
      ...{ mode: 'prepare', administrationThreadId: threadId, configuration: agent.readSet },
      declaration: { kind: 'reference', pullPolicy: 'if-not-present', ref: 'openkit/codex:latest' },
      replaceNow: replace
        ? {
            workspaceId: fixture.workspaceId,
            threadId: env.workThreadId,
            prompt: 'Continue the work.',
          }
        : null,
      ...{ requestId, target: { kind: 'agent', agentId: agent.agentId } },
    }
  );
  const observed = async () => {
    const answer = await preparation.observe({ actor, caller }, { workspaceId, threadId, turnId });
    if (!answer) throw new Error('The Turn has no preparation.');
    const { status, error } = answer.turn;
    return { state: answer.preparation.state, turn: status, error: error ?? null };
  };
  /** The person asks for the result of the ended preparation. */
  const recover = async () => {
    const answer = await preparation.observe({ actor, caller }, { workspaceId, threadId, turnId });
    if (answer?.preparation.state !== 'recovery-required') throw new Error('Nothing to recover.');
    const { authoredCandidate: recoverFrom } = answer.preparation;
    return preparation.recover(
      { actor, caller },
      {
        ...{ mode: 'recover', administrationThreadId: threadId, recoverFrom },
        requestId: randomUUID(),
      }
    );
  };
  /** The stored request of a step, also while the reads of Core get no answer. */
  const request = (step: 'acquire' | 'inspect') => storedRequest(image.dataRoot, host.idOf(step));
  return {
    ...{
      host,
      storage,
      person,
      observed,
      recover,
      request,
      workspaceId,
      turnId,
      dataRoot: fixture.dataRoot,
    },
    /** Somebody changes the agent while its Worker environment is prepared. */
    changeAgent: () => {
      const expectedRevision = `sha256:${'5'.repeat(64)}`;
      selected.agent = { ...agent, readSet: { ...agent.readSet, expectedRevision } };
    },
    passTime: (ms: number) => passRequestTime(image.dataRoot, ms),
    /** Core stops and starts again. Meanwhile this much time goes by, and something else may happen. */
    startAgain,
    /** Core stops and starts again when this much is left of the time that began with the fetched image. */
    startAgainWith: async (left: number) => {
      const began = Date.parse(storedRequest(image.dataRoot, host.idOf('fetch'))?.settledAt ?? '');
      await startAgain(ALLOWED_MS - left - (Date.now() - began));
    },
    /** The person stops the Turn. As no Worker has it, Execution ends it at once. */
    interrupt: async () => {
      await recordTurnInterruption(workspaceHistory(fixture.dataRoot, workspaceId, caller), {
        ...{ requestId: randomUUID(), threadId, turnId },
        actor: { kind: 'user', id: actor.userId },
        authentication: { credentialKind: 'session', credentialId: env.sessionId },
      });
      await endTurn(workspaceHistory(fixture.dataRoot, workspaceId, CORE_CALLER), turnId, {
        ...{ outcome: 'interrupted', completedAt: new Date().toISOString() },
        error: { code: 'turn_interrupted', message: 'Turn was interrupted.' },
      });
    },
    ended: () =>
      vi.waitFor(
        async () => {
          const answer = await observed();
          expect(answer.state).not.toBe('pending');
          return answer;
        },
        { timeout: 10_000, interval: 50 }
      ),
  };
}
type Preparing = Awaited<ReturnType<typeof preparing>>;

const refused = {
  ...{ state: 'failed', turn: 'failed' },
  error: expect.objectContaining(imagePreparationFailed),
};
const outOfTime = {
  ...{ state: 'recovery-required', turn: 'failed' },
  error: expect.objectContaining(imagePreparationInterrupted),
};
/** The person stopped it. The Turn never says that it failed. */
const stopped = {
  ...{ state: 'recovery-required', turn: 'interrupted' },
  error: expect.objectContaining({ code: 'turn_interrupted' }),
};
const open = { state: 'pending', turn: 'running', error: null };

const steps = [
  ['the lookup', 'acquire', ['fetch', 'acquire']],
  ['the inspection', 'inspect', ['fetch', 'acquire', 'inspect']],
] as const;

/** The Host got the request for a step, and Core waits for the answer. */
async function waitingFor(step: ImageStep, { host }: Preparing) {
  await expect.poll(() => host.asked, { timeout: 5_000 }).toContain(step);
  await pause(200);
}

const isWithdrawal = (request: string) =>
  request.includes('"kind":"advance-want"') && request.includes('"want":"absent"');

/** The preparation has ended, and Core ends before the Host learns that it no longer has to answer. */
const withdrawalsCutShort = [
  [
    'the person stopped it and nobody read it before Core ended',
    (work: Preparing) => work.interrupt(),
    stopped,
  ],
  [
    'the person stopped it and storage could not take the withdrawal',
    async (work: Preparing) => {
      work.storage.refusesRequest = isWithdrawal;
      await work.interrupt();
      expect(await work.ended()).toEqual(stopped);
      await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBeGreaterThan(0);
    },
    stopped,
  ],
  [
    'its time was over and storage could not take the withdrawal',
    async (work: Preparing) => {
      work.storage.refusesRequest = isWithdrawal;
      await work.startAgain(ALLOWED_MS + 1_000);
      expect(await work.ended()).toEqual(outOfTime);
      await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBeGreaterThan(0);
    },
    outOfTime,
  ],
] as const;

/** From now on Core stores what the Host says, and cannot read it. */
function readsNothingFromTheEndOf(step: ImageStep, { host, storage }: Preparing) {
  let isSlow = false;
  storage.refusesRead = () => isSlow;
  host.beforeEnd = (ended) => {
    isSlow ||= ended === step;
  };
  host.holds = undefined;
  return () => {
    host.beforeEnd = () => {};
    isSlow = false;
  };
}

/** The ways in which Core comes to read an answer of the Host only after the time for it. */
const late = {
  'storage gives no answer until the end of the time': async (step, work) => {
    await waitingFor(step, work);
    await work.startAgainWith(4_000);
    await pause(300);
    const goOn = readsNothingFromTheEndOf(step, work);
    await pause(4_500);
    expect(work.storage.failed).toBeGreaterThan(0);
    expect(await work.observed()).toEqual(open);
    goOn();
  },
  'Core starts again only then': async (step, work) => {
    await waitingFor(step, work);
    const goOn = readsNothingFromTheEndOf(step, work);
    await expect.poll(() => work.request(step)?.settledAt).toEqual(expect.any(String));
    expect(await work.observed()).toEqual(open);
    await work.startAgain(ALLOWED_MS + 1_000);
    goOn();
  },
  'one read after the answer gets no answer': async (step, work) => {
    await waitingFor(step, work);
    let isRead = false;
    let isDone = false;
    work.storage.afterRead = (answer) => {
      const isOfStep = answer.includes(work.host.idOf(step));
      isRead ||= isOfStep && /"phase":"(failed|succeeded)"/.test(answer);
    };
    work.storage.refusesRead = () => {
      if (!isRead || isDone) return false;
      isDone = true;
      return true;
    };
    work.host.holds = undefined;
    await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBe(1);
    work.passTime(ALLOWED_MS + 1_000);
  },
} satisfies Record<string, (step: 'acquire' | 'inspect', work: Preparing) => Promise<void>>;
const lateWays = Object.keys(late) as (keyof typeof late)[];

describe.each(steps)('%s of the image', (_name, step, asked) => {
  it.each(lateWays)('stays refused when the Host refused it in time and %s', async (way) => {
    const work = await preparing(step);
    work.host.refuses = step;
    await late[way](step, work);
    expect(await work.ended()).toEqual(refused);
    // The Host does nothing twice, and its answer stays as it was stored.
    expect(work.host.asked).toEqual(asked);
    expect(work.request(step)?.lastStatus).toMatchObject({ phase: 'failed' });
  });

  it.each(['the Host says nothing', 'the Host refuses it only then'] as const)(
    'decides nothing after the time until Core can read again, and then ends as interrupted when %s',
    async (answer) => {
      const work = await preparing(step);
      work.host.refuses = step;
      await waitingFor(step, work);
      work.storage.refusesRead = () => true;
      await work.startAgain(ALLOWED_MS + 1_000);
      if (answer === 'the Host refuses it only then') {
        work.host.holds = undefined;
        await expect.poll(() => work.request(step)?.settledAt).toEqual(expect.any(String));
      }
      await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBeGreaterThan(0);
      expect(await work.observed()).toEqual(open);

      work.storage.refusesRead = () => false;
      expect(await work.ended()).toEqual(outOfTime);
      expect(work.host.asked).toEqual(asked);
    }
  );

  it('gives a recover its result by a new check, without a second fetch, when the Host said nothing in time', async () => {
    // A-PRT-115
    const work = await preparing(step);
    await waitingFor(step, work);
    await work.startAgain(ALLOWED_MS + 1_000);
    expect(await work.ended()).toEqual(outOfTime);
    // The Turn ends before the Host is told. An answer before that is stored and used.
    await expect.poll(() => work.host.wanted, { timeout: 5_000 }).toEqual([]);
    work.host.holds = undefined;
    expect(await work.recover()).toMatchObject({ resolvedCandidate: expect.anything() });
    expect(work.host.asked).toEqual([...asked, 'acquire', 'inspect']);
    expect(await work.observed()).toEqual(outOfTime);
  });

  it('gives a recover its result without a second fetch when the Host succeeded after the time but before the withdrawal', async () => {
    // A-PRT-115
    const work = await preparing(step);
    await waitingFor(step, work);
    work.storage.refusesRequest = isWithdrawal;
    await work.startAgain(ALLOWED_MS + 1_000);
    expect(await work.ended()).toEqual(outOfTime);
    work.host.holds = undefined;
    await expect
      .poll(() => work.request(step)?.lastStatus, { timeout: 5_000 })
      .toMatchObject({ phase: 'succeeded' });
    work.storage.refusesRequest = () => false;
    expect(await work.recover()).toMatchObject({ resolvedCandidate: expect.anything() });
    expect(work.host.asked).toEqual(['fetch', 'acquire', 'inspect']);
    expect(await work.observed()).toEqual(outOfTime);
  });

  it.each(['the time is over', 'the person stopped it'] as const)(
    'is no longer wanted from the Host when %s',
    async (end) => {
      const work = await preparing(step);
      await waitingFor(step, work);
      expect(work.request(step)).toMatchObject({ want: 'run' });
      if (end === 'the time is over') await work.startAgain(ALLOWED_MS + 1_000);
      else await work.interrupt();
      expect(await work.ended()).toEqual(end === 'the time is over' ? outOfTime : stopped);
      await expect
        .poll(() => work.request(step)?.want, { timeout: 5_000 })
        .toMatch(/^(absent|forget)$/);
    }
  );

  it.each(withdrawalsCutShort)(
    'is no longer wanted from the Host after Core starts again when %s',
    async (_way, cutShort, end) => {
      // A-PRT-23, A-PRT-41. The end of the Turn is final, and only the Host still has to be told.
      const work = await preparing(step);
      await waitingFor(step, work);
      expect(work.host.wanted).toEqual([step]);
      await cutShort(work);

      expect(work.host.wanted).toEqual([step]);
      await work.startAgain(1_000, () => {
        work.storage.refusesRequest = () => false;
      });
      await expect.poll(() => work.host.wanted, { timeout: 5_000 }).toEqual([]);
      expect(work.request(step)?.want).toMatch(/^(absent|forget)$/);
      expect(await work.observed()).toEqual(end);
      expect(work.host.asked).toEqual(asked);
    }
  );

  it('is withdrawn with pauses between the tries while storage is slow after the person stopped it', async () => {
    const work = await preparing(step);
    await waitingFor(step, work);
    // The exchange does not repeat a write by itself after this error, so each refusal is one try.
    work.storage.refusal = () => new ControlStoreBusyError();
    work.storage.refusesRequest = isWithdrawal;
    await work.interrupt();
    expect(await work.ended()).toEqual(stopped);
    await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBeGreaterThan(0);
    const { failed } = work.storage;
    await pause(1_500);
    expect(work.storage.failed - failed).toBeLessThan(5);

    work.storage.refusesRequest = () => false;
    await expect.poll(() => work.host.wanted, { timeout: 10_000 }).toEqual([]);
    expect(await work.observed()).toEqual(stopped);
    expect(work.host.asked).toEqual(asked);
  });
});

it.each([
  'storage gives no answer until the end of the time',
  'Core starts again only then',
] as const)('uses the inspection that the Host made in time when %s', async (way) => {
  const work = await preparing('inspect');
  await late[way]('inspect', work);
  expect(await work.ended()).toMatchObject({ state: 'resolved', turn: 'completed' });
  expect(work.host.asked).toEqual(['fetch', 'acquire', 'inspect']);
});

it('asks for no inspection after the time when storage could not take the request before', async () => {
  const work = await preparing('acquire');
  await waitingFor('acquire', work);
  let isSlow = true;
  work.storage.refusesRequest = (request) => isSlow && request.includes('"operation":"inspect"');
  await work.startAgainWith(3_000);
  work.host.holds = undefined;
  await expect.poll(() => work.storage.failed, { timeout: 2_500 }).toBeGreaterThan(0);
  expect(await work.observed()).toEqual(open);

  expect(await work.ended()).toEqual(outOfTime);
  isSlow = false;
  await pause(300);
  expect(work.host.asked).toEqual(['fetch', 'acquire']);
});

/** The Host has fetched the image, and storage never takes the request for the lookup. */
async function withoutALookup() {
  const work = await preparing('fetch');
  await expect.poll(() => work.host.asked, { timeout: 5_000 }).toEqual(['fetch']);
  let isSlow = true;
  work.storage.refusesRequest = (request) =>
    isSlow && request.includes('"operation":"acquire","imageReference":"sha256:');
  work.host.holds = undefined;
  await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBeGreaterThan(0);
  expect(await work.observed()).toEqual(open);
  const takesRequests = () => {
    isSlow = false;
  };
  return { ...work, takesRequests };
}

/** The ways in which the time ends that began when the Host had fetched the image. */
const endsWithoutALookup = {
  'Core runs until then': async (work) => {
    await work.startAgainWith(3_000);
    expect(await work.observed()).toEqual(open);
  },
  'Core starts again only then': async (work) => {
    work.takesRequests();
    await work.startAgain(ALLOWED_MS + 1_000);
  },
  'Core starts again twice meanwhile': async (work) => {
    await work.startAgain(ALLOWED_MS / 2);
    await pause(300);
    expect(await work.observed()).toEqual(open);
    work.takesRequests();
    await work.startAgain(ALLOWED_MS / 2 + 1_000);
  },
  'Core cannot read at first after a start': async (work) => {
    work.takesRequests();
    const { failed } = work.storage;
    work.storage.refusesRead = () => true;
    await work.startAgain(ALLOWED_MS + 1_000);
    await expect.poll(() => work.storage.failed, { timeout: 5_000 }).toBeGreaterThan(failed);
    expect(await work.observed()).toEqual(open);
    work.storage.refusesRead = () => false;
  },
} satisfies Record<string, (work: Awaited<ReturnType<typeof withoutALookup>>) => Promise<void>>;

it.each(Object.keys(endsWithoutALookup) as (keyof typeof endsWithoutALookup)[])(
  'asks the Host nothing after the time when storage never took the request for the lookup and %s',
  async (way) => {
    // A-FLT-57, A-FLT-79. The time began when the Host had the image, also when nothing else is stored.
    const work = await withoutALookup();
    await endsWithoutALookup[way](work);
    expect(await work.ended()).toEqual(outOfTime);
    work.takesRequests();
    await pause(300);
    expect(work.host.asked).toEqual(['fetch']);
  }
);

it('goes on after a start in time when storage takes the request for the lookup only then', async () => {
  const work = await withoutALookup();
  work.takesRequests();
  await work.startAgainWith(20_000);
  expect(await work.ended()).toMatchObject({ state: 'resolved', turn: 'completed' });
  expect(work.host.asked).toEqual(['fetch', 'acquire', 'inspect']);
});

it.each([
  ['fetches', 'fetch', ['fetch']],
  ['looks up', 'acquire', ['fetch', 'acquire']],
  ['inspects', 'inspect', ['fetch', 'acquire', 'inspect']],
] as const)(
  'fails, and asks the Host nothing more, when somebody changes the agent while the Host %s the image',
  async (_does, step, asked) => {
    // A-PRT-115. A changed agent is a decided failure. Only a withdrawn credential asks for recovery.
    const work = await preparing(step);
    await waitingFor(step, work);
    work.changeAgent();
    work.host.holds = undefined;
    expect(await work.ended()).toEqual({
      ...{ state: 'failed', turn: 'failed' },
      error: expect.objectContaining({
        code: 'effect_failed',
        message: expect.stringMatching(/^Agent configuration .* changed/),
      }),
    });
    await pause(100);
    expect(work.host.asked).toEqual(asked);
  }
);

it('stays stopped by the person when Core reads only later that the Host had refused it', async () => {
  const work = await preparing('inspect');
  work.host.refuses = 'inspect';
  await waitingFor('inspect', work);
  const goOn = readsNothingFromTheEndOf('inspect', work);
  await expect.poll(() => work.request('inspect')?.settledAt).toEqual(expect.any(String));
  await work.interrupt();
  goOn();
  await work.startAgain(ALLOWED_MS + 1_000);
  await pause(300);
  expect(await work.observed()).toEqual(stopped);
});

it('ends as the person stopped it when that comes just before Core stores the refusal', async () => {
  const work = await preparing('inspect');
  work.host.refuses = 'inspect';
  await waitingFor('inspect', work);
  const client = getCoreStorageClient(work.dataRoot);
  const write = client.write.bind(client);
  let stops = 0;
  vi.spyOn(client, 'write').mockImplementation((async (...input: Parameters<typeof write>) => {
    if (input[1].op === 'history.worker-env.fail-prepare') {
      stops += 1;
      if (stops === 1) await work.interrupt();
    }
    return write(...input);
  }) as typeof client.write);
  work.host.holds = undefined;
  expect(await work.ended()).toEqual(stopped);
  expect(stops).toBeGreaterThan(0);
});

it('stays refused when the person stops it only after Core stored the refusal', async () => {
  const work = await preparing();
  work.host.refuses = 'inspect';
  expect(await work.ended()).toEqual(refused);
  await expect(work.interrupt()).rejects.toMatchObject({ code: 'turn_not_interruptible' });
  work.storage.refusesRead = () => true;
  await work.startAgain(ALLOWED_MS + 1_000);
  expect(await work.observed()).toEqual(refused);
});

// A-PRT-114, A-PRT-116. Only a sign-out calls for recovery.
const signedOut = {
  state: 'recovery-required',
  turn: 'failed',
  error: { code: 'recovery_required' },
};
const changes = [
  ['signed out', signedOut],
  ['no administrator', { state: 'failed', turn: 'failed', error: { code: 'effect_failed' } }],
] as const;

describe.each(changes)('the person is %s', (change, end) => {
  it.each(checks)('stops before inspection when authority changes at the %s', async (check) => {
    const work = await preparing('acquire', check === 'affected storage check');
    await waitingFor('acquire', work);
    work.person.before = (at) => {
      if (at === check) work.person.state = change;
    };
    work.host.holds = undefined;
    const answer = await work.ended();
    expect(work.person.state).toBe(change);
    expect(work.host.asked).toEqual(['fetch', 'acquire']);
    expect(answer).toMatchObject(end);
    if (check === 'affected storage check' && change === 'no administrator') {
      expect(answer.error?.message).toBe(WORKSPACE_ACCESS_DENIED.message);
    }
  });

  it('uses the current authority when the Host gave no answer in time', async () => {
    const work = await preparing('acquire');
    await waitingFor('acquire', work);
    // Core reads the unanswered lookup after the time is over, before it checks the person again.
    await work.startAgain(ALLOWED_MS + 1_000, () => {
      work.storage.afterRead = (answer) => {
        if (!answer.includes(work.host.idOf('acquire'))) return;
        work.person.before = (at) => {
          if (at === 'first administrator check') work.person.state = change;
        };
      };
    });
    const answer = await work.ended();
    expect(work.person.state).toBe(change);
    expect(work.host.asked).toEqual(['fetch', 'acquire']);
    expect(answer).toMatchObject(end);
    if (change === 'signed out')
      expect(answer.error?.message).not.toBe(imagePreparationInterrupted.message);
  });

  it('keeps the Turn open until storage can answer about the original sign-in', async () => {
    const work = await preparing('acquire');
    await waitingFor('acquire', work);
    work.person.before = (at) => {
      if (at === 'first administrator check') work.person.state = change;
    };
    work.person.cannotRead = true;
    work.host.holds = undefined;
    // Wait for a retry or an early end so a single unanswered read cannot pass the check.
    await expect
      .poll(async () => work.person.unanswered > 1 || (await work.observed()).state !== 'pending', {
        timeout: 5_000,
      })
      .toBe(true);
    expect(await work.observed()).toEqual(open);
    expect(work.person.unanswered).toBeGreaterThan(0);
    work.person.cannotRead = false;
    expect(await work.ended()).toMatchObject(end);
    expect(work.host.asked).toEqual(['fetch', 'acquire']);
  });
});

it('requires recovery when the person signs out as Core reads a changed agent', async () => {
  const work = await preparing('acquire');
  await waitingFor('acquire', work);
  work.changeAgent();
  work.person.before = (at) => {
    if (at === 'agent read') work.person.state = 'signed out';
  };
  work.host.holds = undefined;
  const answer = await work.ended();
  expect(work.person.state).toBe('signed out');
  expect(work.host.asked).toEqual(['fetch', 'acquire']);
  expect(answer).toMatchObject(signedOut);
});

it('requires recovery after sign-out even when the Host refused the image in time', async () => {
  // A-PRT-116
  const work = await preparing('inspect');
  work.host.refuses = 'inspect';
  await waitingFor('inspect', work);
  const goOn = readsNothingFromTheEndOf('inspect', work);
  await expect.poll(() => work.request('inspect')?.settledAt).toEqual(expect.any(String));
  work.person.state = 'signed out';
  goOn();
  await work.startAgain(ALLOWED_MS + 1_000);
  const { state, error } = await work.ended();
  expect(state).toBe('recovery-required');
  expect(error).toMatchObject({ code: 'recovery_required' });
});
