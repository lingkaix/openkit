// openkit-test-platform: posix
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import {
  type Caller,
  type Core,
  copyRoot,
  disposeCores,
  mergeBootConfig,
  ok,
  readStandingConfig,
  SERVER_RUNTIME_KEY,
  startCore,
} from '../test-support/core-process.js';
import { type ModelProvider, startModelProvider } from '../test-support/model-provider-stub.js';
import {
  applyOneWorkerPerSandbox,
  COMPLETED,
  completeTurn,
  configureHost,
  configureNewHost,
  endOfTask,
  enrollHost,
  OutsideHost,
  openBeforeTheHost,
  readTask,
  seedWorkers,
  startTask,
  WORKER_AGENT,
  type WorkerSeed,
  workerTurn,
} from '../test-support/outside-host.js';

let provider: ModelProvider;
let seed: WorkerSeed;
let pair: Awaited<ReturnType<typeof preparePair>>;

beforeAll(async () => {
  provider = await startModelProvider();
  seed = await seedWorkers(provider);
  pair = await preparePair();
}, 180_000);

afterAll(async () => {
  await disposeCores();
  await provider?.close();
});

async function readBootNanoHost(dataRoot: string): Promise<Record<string, unknown>> {
  const boot = JSON.parse(await readFile(join(dataRoot, 'config', 'boot.jsonc'), 'utf8')) as {
    nanohost: Record<string, unknown>;
  };
  return boot.nanohost;
}

async function setAdditionalIdentityIds(
  dataRoot: string,
  additionalIdentityIds: readonly string[]
): Promise<void> {
  const nanohost = await readBootNanoHost(dataRoot);
  await mergeBootConfig(dataRoot, { nanohost: { ...nanohost, additionalIdentityIds } });
}

async function postureCodes(core: Core, session: Caller): Promise<string[]> {
  const report = ok(await core.call('diagnostics.security-posture', {}, session)) as {
    findings: { code: string }[];
  };
  return report.findings.map((finding) => finding.code);
}

// A-FLT-18, A-FLT-22, A-FLT-54. Core authenticates each connection and owns each claim.
// OutsideHost supplies simulated effects over the production HTTP/2 listener.
it('admits only configured Hosts and preserves ownership while a sibling is disconnected', async () => {
  seed.needHost();
  const { workspaceId, owner, administrator } = seed.team;
  const { core: initial, host: a } = await openBeforeTheHost(seed);
  await applyOneWorkerPerSandbox(initial, administrator);
  const { core: former, host: c } = await configureNewHost(initial, 'former-host');
  await enrollHost(former, administrator);
  const { core: single, host: b } = await configureNewHost(former, 'second-host');
  await enrollHost(single, administrator);
  a.moveTo(b);
  c.moveTo(b);
  await expect(a.connect()).rejects.toThrow('nanohost_transport_other_host_configured');

  const { dataRoot } = single;
  await setAdditionalIdentityIds(dataRoot, ['stand-in-host']);
  await expect(a.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  expect(await postureCodes(single, administrator.session)).toContain('listener_restart_pending');
  await single.stop();

  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const core = await start();
  await expect(c.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  a.worker = async (turn) => {
    await turn.start();
    await held;
    turn.say('Done.');
    await turn.finish(COMPLETED);
  };
  const incompatible = a.secondConnection();
  incompatible.transportRevision = '0';
  await expect(incompatible.connect()).rejects.toThrow('nanohost_protocol_mismatch');
  const previous = a.secondConnection();
  previous.transportRevision = '6';
  await expect(previous.connect()).rejects.toThrow('nanohost_protocol_mismatch');
  expect(previous.reportedAt).toBe(0);
  expect(previous.imageRequests).toEqual([]);
  await a.connect();
  const first = await startTask(core, workspaceId, owner);
  const replies = { a: 0, b: 0, aAbsent: 0, bAbsent: 0 };
  let priorBCollections = 0;
  try {
    await workerTurn(a, first);
    await b.connect();
    for (const hostId of ['stand-in-host', 'second-host']) {
      const view = ok(await core.call('nanohost.fence-read', { hostId }, administrator.session));
      expect(view).toMatchObject({ isConfigured: true, refusal: { code: 'nanohost_online' } });
      expect(
        await core.call(
          'nanohost.fence',
          { hostId, expectedRevision: view.expectedRevision, machineCannotRunAgain: true },
          administrator.session
        )
      ).toMatchObject({ status: 409, body: { code: 'nanohost_online' } });
    }
    const second = await startTask(core, workspaceId, owner);
    await workerTurn(b, second);
    expect((await readTask(core, first, owner)).status).toBe('running');
    expect((await endOfTask(core, b, second, owner)).status).toBe('completed');
    expect(a.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId]);
    expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([second.turnId]);
    priorBCollections = b.collections.length;
    for (const [peer, who] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      peer.beforeReport = async (event) => {
        if (event.kind !== 'transfer') return;
        replies[who]++;
        if ('result' in event && (event.result as { state?: string })?.state === 'absent') {
          replies[who === 'a' ? 'aAbsent' : 'bAbsent']++;
        }
      };
    }
  } finally {
    release();
  }
  const outcome = await endOfTask(core, a, first, owner);
  expect(
    outcome.status,
    JSON.stringify({ ...replies, siblingCollections: b.collections.length - priorBCollections })
  ).toBe('completed');
  expect(replies.a).toBeGreaterThan(0);
  expect(replies.b).toBe(0);
  expect(b.collections.length).toBe(priorBCollections);
  await a.disconnect();
  a.worker = completeTurn;
  const independent = await startTask(core, workspaceId, owner);
  expect((await endOfTask(core, b, independent, owner)).status).toBe('completed');
  await b.disconnect();
  await core.stop();

  const next = await start();
  await b.connect();
  b.answersImages = false;
  const pinned = await startTask(next, workspaceId, owner, first.threadId);
  await expect
    .poll(async () => (await readTask(next, pinned, owner)).startWait?.reason, { timeout: 30_000 })
    .toBe('no_host_connected');
  expect(b.openImages).toBe(0);
  expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([
    expect.any(String),
    independent.turnId,
  ]);
  b.answersImages = true;
  const workspace = ok(
    await next.call('workspace.create', { name: 'Other Workspace' }, owner.session)
  );
  const other = await startTask(next, workspace.id, owner);
  expect((await endOfTask(next, b, other, owner)).status).toBe('completed');
  expect((await readTask(next, pinned, owner)).startWait?.reason).toBe('no_host_connected');
  let aInspections = 0;
  let bInspections = 0;
  a.beforeReport = async ({ kind }) => {
    if (kind === 'storage') aInspections++;
  };
  b.beforeReport = async ({ kind }) => {
    if (kind === 'storage') bInspections++;
  };
  await a.connect();
  await workerTurn(a, pinned).catch(async (cause: unknown) => {
    const result = await readTask(next, pinned, owner);
    throw new Error(
      JSON.stringify({
        aInspections,
        bInspections,
        status: result.status,
        code: result.error?.code,
      }),
      { cause }
    );
  });
  expect(aInspections).toBeGreaterThan(0);
  expect(bInspections).toBe(0);
  expect((await endOfTask(next, a, pinned, owner)).status).toBe('completed');
  expect(a.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId, pinned.turnId]);
  await expect(c.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  expect(c.turns).toHaveLength(0);

  // With both online, the default Host's files stay on the default even after A reconnected.
  aInspections = 0;
  bInspections = 0;
  const onDefault = await startTask(next, workspaceId, owner, independent.threadId);
  await workerTurn(b, onDefault);
  expect((await endOfTask(next, b, onDefault, owner)).status).toBe('completed');
  expect(bInspections).toBeGreaterThan(0);
  expect(aInspections).toBe(0);

  expect(a.failure).toBeUndefined();
  expect(b.failure).toBeUndefined();
  await setAdditionalIdentityIds(dataRoot, []);
  expect(a.failure).toBeUndefined();
  expect(b.failure).toBeUndefined();
  expect(await postureCodes(next, administrator.session)).toContain('listener_restart_pending');
  for (const hostId of ['stand-in-host', 'second-host']) {
    const view = ok(await next.call('nanohost.fence-read', { hostId }, administrator.session));
    expect(view).toMatchObject({ isConfigured: true, refusal: { code: 'nanohost_online' } });
  }
  await setAdditionalIdentityIds(dataRoot, ['stand-in-host']);
  expect(a.failure).toBeUndefined();
  expect(b.failure).toBeUndefined();
  expect(await postureCodes(next, administrator.session)).not.toContain('listener_restart_pending');
  await next.stop();
  await setAdditionalIdentityIds(dataRoot, []);
  const omitted = await start();
  await expect(a.connect()).rejects.toThrow('nanohost_transport_other_host_configured');
  await b.connect();
  b.worker = completeTurn;
  const afterOmit = await startTask(omitted, workspaceId, owner);
  expect((await endOfTask(omitted, b, afterOmit, owner)).status).toBe('completed');
  await omitted.stop();
}, 180_000);

// A-FLT-18, A-FLT-54. A configured name still needs a current credential for this Data Root.
it('checks deployment and revocation independently of startup membership', async () => {
  seed.needHost();
  const { administrator } = seed.team;
  const { core: initial, host: a } = await openBeforeTheHost(seed);
  const { core: single, host: b } = await configureNewHost(initial, 'default-host');
  await enrollHost(single, administrator);
  a.moveTo(b);
  const { dataRoot } = single;
  await single.stop();
  const nanohost = await readBootNanoHost(dataRoot);
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  await mergeBootConfig(dataRoot, {
    nanohost: {
      ...nanohost,
      additionalIdentityIds: ['stand-in-host'],
      deploymentId: 'dep_00000000-0000-7000-8000-000000000001',
    },
  });
  await expect(start()).rejects.toThrow(/nanohost\.deploymentId/);

  await mergeBootConfig(dataRoot, {
    nanohost: { ...nanohost, additionalIdentityIds: ['stand-in-host'] },
  });
  const core = await start();
  await b.connect();
  await a.connect();
  const items = ok(await core.call('credential.list', {}, administrator.session)).items;
  const credential = items.find(
    (item: { kind: string; record: { ownerNanoHostIdentityId?: string } }) =>
      item.kind === 'nanohost-transport' && item.record.ownerNanoHostIdentityId === 'stand-in-host'
  );
  expect(credential?.record.status).toBe('active');
  const reply = ok(
    await core.call(
      'credential.revoke',
      { kind: 'nanohost-transport', id: credential.id },
      administrator.session
    )
  );
  expect(reply.status).toBe('revoked');
  await expect(a.secondConnection().connect()).rejects.toThrow(
    'nanohost_transport_admission_unauthorized'
  );
  const target = ok(await core.call('nanohost.runtime-target', {}, administrator.session));
  expect(target.ready).toBe(true);
  await expect(b.secondConnection().connect()).rejects.toThrow('nanohost_transport_host_connected');
}, 120_000);

// A-FLT-41, A-FLT-47, A-FLT-57. Recover the accepted report on the original Host.
it('fills the other Host when the default is busy and recovers its answer after Core is lost', async () => {
  seed.needHost();
  const { administrator, workspaceId, owner } = seed.team;
  const { core: initial, host: a } = await openBeforeTheHost(seed);
  await applyOneWorkerPerSandbox(initial, administrator);
  const { core: single, host: b } = await configureNewHost(initial, 'recovery-default');
  await enrollHost(single, administrator);
  a.moveTo(b);
  const { dataRoot } = single;
  await single.stop();
  await setAdditionalIdentityIds(dataRoot, ['stand-in-host']);
  const start = () => startCore({ dataRoot, mode: 'server', identified: true });
  const core = await start();

  const onB = Promise.withResolvers<void>();
  const onA = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  b.worker = async (turn) => {
    await turn.start();
    await onB.promise;
    turn.say('Work on the default Host.');
    await turn.finish();
  };
  a.worker = async (turn) => {
    await turn.start();
    await onA.promise;
    turn.say('Answer on the other Host.');
    await turn.finish();
  };
  const ordinary = a.exported;
  a.exported = async () => {
    a.exported = ordinary;
    await core.kill();
    lost.resolve();
    return null;
  };
  await b.connect();
  const first = await startTask(core, workspaceId, owner);
  await workerTurn(b, first);
  await a.connect();
  const second = await startTask(core, workspaceId, owner);
  try {
    await workerTurn(a, second);
    onB.resolve();
    expect((await endOfTask(core, b, first, owner)).status).toBe('completed');
  } finally {
    onB.resolve();
    onA.resolve();
  }
  await lost.promise;
  await Promise.all([a.disconnect(), b.disconnect()]);

  const next = await start();
  const collections = b.collections.length;
  let wrongReplies = 0;
  b.beforeReport = async ({ kind }) => {
    if (kind === 'transfer') wrongReplies++;
  };
  await b.connect();
  await a.connect();
  const recovered = await endOfTask(next, a, second, owner);
  expect(recovered.status).toBe('completed');
  expect(recovered.items).toContainEqual(
    expect.objectContaining({ type: 'assistant-message', text: 'Answer on the other Host.' })
  );
  expect(a.turns.map(({ lineage }) => lineage.turnId)).toEqual([second.turnId]);
  expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([first.turnId]);
  expect(wrongReplies).toBe(0);
  expect(b.collections.length).toBe(collections);
}, 180_000);

const additional = 'stand-in-host';
const primary = 'z-default-host';
const observation = { timeout: 30_000 };

/** Stops a Core that has both Hosts, so that each case opens a copy of it. */
async function preparePair() {
  seed.needHost();
  const { administrator } = seed.team;
  const { core: initial, host } = await openBeforeTheHost(seed);
  await applyOneWorkerPerSandbox(initial, administrator);
  const { core: single, host: b } = await configureNewHost(initial, primary);
  await enrollHost(single, administrator);
  const a = host.another();
  a.moveTo(b);
  const { document: agent } = await readStandingConfig(single, administrator.session, {
    scopeKind: 'server',
    ownerId: 'server',
    kind: 'agent',
    instanceId: WORKER_AGENT,
  });
  const digest: string = agent.runtime.image.ref;
  expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(digest).toBe(seed.host.image.digest);
  const { dataRoot } = single;
  const { document: runtime } = await readStandingConfig(
    single,
    administrator.session,
    SERVER_RUNTIME_KEY
  );
  expect(
    (runtime.nanohost as { maxActiveTurnsPerSandbox?: number } | undefined)
      ?.maxActiveTurnsPerSandbox
  ).toBe(1);
  await single.stop();
  return { dataRoot, a, b, digest };
}

async function openPair() {
  const { administrator } = seed.team;
  const { digest, ...prepared } = pair;
  const dataRoot = await copyRoot(prepared.dataRoot);
  const slots = join(dirname(prepared.dataRoot), `${primary}-credentials`);
  const b = new OutsideHost(await configureHost(dataRoot, slots, primary), prepared.b);
  const a = prepared.a.another();
  a.moveTo(b);
  await setAdditionalIdentityIds(dataRoot, [additional]);
  const core = await startCore({ dataRoot, mode: 'server', identified: true });
  const cleanup = async () =>
    ok(await core.call('administration.cleanup-read', {}, administrator.session));
  const capacity = async () => (await cleanup()).hostCapacity;
  return { a, b, core, cleanup, capacity, digest };
}

// Readiness is a different exchange. Count only inventory requests that Core acknowledged.
async function synchronized(host: OutsideHost) {
  const send = host.reportAgain.bind(host);
  let accepted = 0;
  host.reportAgain = async () => {
    const reply = await send();
    if (reply.status === 200) accepted++;
    return reply;
  };
  await host.connect();
  await expect.poll(() => accepted, observation).toBeGreaterThan(0);
  return () => accepted;
}

function slot(runtimeTargetId: string, connected: boolean, occupiedSlots: number) {
  return {
    runtimeTargetId,
    connected,
    slotCount: 1,
    occupiedSlots,
    closingSlots: 0,
    heldUnprovedSlots: 0,
  };
}

// A-FLT-18, A-FLT-22, A-FLT-54. A ready connection with no Sync cannot own a fresh Turn.
it.each(['before', 'after'] as const)(
  'starts once on the synchronized Host when its sibling leaves %s submission',
  async (loss) => {
    const { owner, workspaceId } = seed.team;
    const { a, b, core, cleanup, capacity } = await openPair();
    const release = Promise.withResolvers<void>();
    b.worker = async (turn) => {
      await turn.start();
      await release.promise;
      turn.say('The place is free.');
      await turn.finish(COMPLETED);
    };
    const exchanges = await synchronized(b);
    const prior = await startTask(core, workspaceId, owner);
    const busy = slot(primary, true, 1);
    const disconnected = slot(additional, false, 0);
    const drop = async () => {
      await a.disconnect();
      await expect.poll(capacity, observation).toEqual([disconnected, busy]);
      expect(a.reportedAt).toBe(0);
    };
    const waiting = await (async () => {
      try {
        await workerTurn(b, prior);
        b.worker = completeTurn;
        a.reports = false;
        await a.connect();
        const ready = slot(additional, true, 0);
        await expect.poll(capacity, observation).toEqual([ready, busy]);
        if (loss === 'before') await drop();
        const fresh = await startTask(core, workspaceId, owner);
        expect(fresh.threadId).not.toBe(prior.threadId);
        const rounds = exchanges();
        await expect.poll(exchanges, observation).toBeGreaterThan(rounds + 10);
        const view = await cleanup();
        expect(view.hostCapacity).toEqual([loss === 'before' ? disconnected : ready, busy]);
        expect(view.items).toContainEqual(
          expect.objectContaining({
            source: 'execution-attempt',
            target: expect.objectContaining({ turnId: fresh.turnId }),
            state: expect.objectContaining({ phase: 'open', disposition: 'not_accepted' }),
          })
        );
        expect(a.reportedAt).toBe(0);
        expect(a.turns).toHaveLength(0);
        expect(b.turns).toHaveLength(1);
        if (loss === 'after') await drop();
        return fresh;
      } finally {
        release.resolve();
      }
    })();
    expect((await endOfTask(core, b, prior, owner)).status).toBe('completed');
    await workerTurn(b, waiting).catch(async (cause: unknown) => {
      const turn = await readTask(core, waiting, owner);
      throw new Error(
        JSON.stringify({
          status: turn.status,
          wait: turn.startWait?.reason,
          code: turn.error?.code,
          capacity: await capacity(),
          aReports: a.reportedAt,
          bStarts: b.turns.length,
        }),
        { cause }
      );
    });
    expect((await endOfTask(core, b, waiting, owner)).status).toBe('completed');
    expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([prior.turnId, waiting.turnId]);
    expect(a.turns).toHaveLength(0);
    expect(a.reportedAt).toBe(0);
  },
  180_000
);

// A-FLT-18, A-FLT-22. The activated digest is a local archive, not a registry reference.
it.each([
  ['A then B', 'B'],
  ['B then A', 'B'],
  ['A then B', 'A'],
] as const)(
  'connects %s and starts once where the activated archive exists (%s)',
  async (order, inventory) => {
    const { owner, workspaceId } = seed.team;
    const { a, b, core, capacity, digest } = await openPair();
    a.localArchives = new Map(inventory === 'B' ? [] : [[digest, 'present']]);
    b.localArchives = new Map(inventory === 'A' ? [] : [[digest, 'present']]);
    for (const peer of order === 'A then B' ? [a, b] : [b, a]) await synchronized(peer);
    expect(await capacity()).toEqual([slot(additional, true, 0), slot(primary, true, 0)]);
    expect([a.localArchives.has(digest), b.localArchives.has(digest)]).toEqual([
      inventory !== 'B',
      inventory !== 'A',
    ]);
    const reads: string[] = [];
    for (const peer of [a, b]) {
      peer.beforeReport = async (status) => {
        if (status.kind !== 'image' || status.phase !== 'succeeded') return;
        const request = peer.imageRequests.find((r) => r.id === status.id);
        if (request?.operation !== 'presence') return;
        expect(request).toMatchObject({ digest, session: peer.imageSession });
        const presence = peer.localArchives?.has(digest) ? 'present' : 'absent';
        expect(status.result).toEqual({ digest, presence });
        reads.push((peer === a ? 'A ' : 'B ') + presence);
      };
    }
    const fresh = await startTask(core, workspaceId, owner);
    const result = await endOfTask(core, a, fresh, owner);
    for (const peer of [a, b]) {
      expect(peer.failure).toBeUndefined();
      for (const lookup of peer.archiveLookups) {
        expect(lookup.digest).toBe(digest);
        expect(lookup.outcome).toBe(peer.localArchives?.has(digest) ? 'present' : 'missing');
      }
      if (!peer.localArchives?.has(digest)) {
        expect(peer.turns).toHaveLength(0);
        expect(peer.fetchedImages).toBe(0);
      }
    }
    expect(
      result.status,
      JSON.stringify({
        code: result.error?.code,
        a: a.archiveLookups,
        b: b.archiveLookups,
        launches: [a.turns.length, b.turns.length],
      })
    ).toBe('completed');
    const [worker] = [...a.turns, ...b.turns];
    expect([...a.turns, ...b.turns].map(({ lineage }) => lineage.turnId)).toEqual([fresh.turnId]);
    const chosen = a.turns.length ? a : b;
    expect(chosen).toBe(inventory === 'B' ? b : a);
    expect(reads).toEqual(inventory === 'B' ? ['A absent', 'B present'] : ['A present']);
    expect((chosen === a ? b : a).imageRequests.map((r) => r.operation)).toEqual(
      inventory === 'B' ? ['presence'] : []
    );
    expect(chosen.imageRequests.map((r) => r.operation)).toEqual([
      'presence',
      'acquire',
      'inspect',
    ]);
    expect(new Set(chosen.imageRequests.map((r) => r.id)).size).toBe(3);
    for (const request of chosen.imageRequests)
      expect(request).toMatchObject({ digest, session: chosen.imageSession });
    expect(chosen.inspectedImages).toEqual([chosen.imageRequests[2]?.id]);
    expect(chosen.archiveLookups).toContainEqual({ digest, outcome: 'present' });
    expect(worker?.place.spec.imageDigest).toBe(digest);
  },
  120_000
);

// A-FLT-95, A-FLT-96. A sibling becomes available before the original Host reports the result.
// None of these outcomes proves the absence of the requested archive.
it.each(['unreadable', 'deadline', 'unknown', 'mismatch'] as const)(
  'does not move a Turn after a local image result of %s',
  async (outcome) => {
    const { owner, workspaceId } = seed.team;
    const { a, b, core, capacity, digest } = await openPair();
    const different = `sha256:${'e'.repeat(64)}`;
    const entry = outcome === 'mismatch' ? 'present' : outcome;
    a.localArchives = new Map([[digest, 'present']]);
    b.localArchives = new Map([[digest, 'present']]);
    if (outcome === 'mismatch') {
      expect(different).not.toBe(digest);
      a.imagesByReference.set(digest, { digest: different });
    }
    let observed = false;
    let lookupId: string | undefined;
    a.beforeReport = async (status) => {
      if (status.kind !== 'image' || observed) return;
      const request = a.imageRequests.find((r) => r.id === status.id);
      expect(request).toMatchObject({ digest, session: a.imageSession });
      if (request?.operation === 'presence') {
        expect(status).toMatchObject({
          phase: 'succeeded',
          result: { digest, presence: 'present' },
        });
        expect(b.reportedAt).toBe(0);
        expect(a.archiveLookups).toEqual([]);
        lookupId = status.id;
        a.localArchives = new Map([[digest, entry]]);
        return;
      }
      expect(lookupId).toBeDefined();
      expect(status.id).not.toBe(lookupId);
      expect(request?.operation).toBe('acquire');
      expect(b.reportedAt).toBe(0);
      expect(a.archiveLookups).toEqual([{ digest, outcome: entry }]);
      if (outcome === 'unknown') {
        expect(status).toMatchObject({
          phase: 'unknown',
          what: 'image.acquire import failed after backend contact',
          inspection: 'inspect_local_image_store',
        });
      } else if (outcome === 'mismatch') {
        expect(status).toMatchObject({ phase: 'succeeded', result: { digest: different } });
      } else {
        expect(status).toMatchObject({
          phase: 'failed',
          residue: 'none',
          cause:
            outcome === 'deadline'
              ? 'image.acquire deadline exceeded'
              : 'image.acquire import failed',
        });
      }
      await synchronized(b);
      expect(await capacity()).toEqual([slot(additional, true, 0), slot(primary, true, 0)]);
      observed = true;
    };
    await synchronized(a);
    const fresh = await startTask(core, workspaceId, owner);
    const result = await endOfTask(core, a, fresh, owner);
    expect(observed).toBe(true);
    expect(a.imageRequests.map((r) => r.operation)).toEqual(['presence', 'acquire']);
    expect(b.imageRequests).toEqual([]);
    expect(a.archiveLookups).toEqual([{ digest, outcome: entry }]);
    if (outcome !== 'mismatch') expect(a.fetchedImages).toBe(0);
    expect(result).toMatchObject({ status: 'failed', error: { code: 'worker_image_unavailable' } });
    expect(b.archiveLookups).toEqual([]);
    expect([a.turns.length, b.turns.length]).toEqual([0, 0]);
  },
  120_000
);

// A-FLT-95/96. A read cannot authorize acquire on a different Host on an inconclusive answer.
it.each(['unreadable', 'deadline', 'unknown', 'mismatch', 'unsupported'] as const)(
  'does not attempt acquisition after a presence result of %s',
  async (outcome) => {
    const { owner, workspaceId } = seed.team;
    const { a, b, core, capacity, digest } = await openPair();
    if (outcome === 'unsupported' || outcome === 'mismatch') a.presenceFault = outcome;
    else a.localArchives = new Map([[digest, outcome]]);
    b.localArchives = new Map([[digest, 'present']]);
    let observed = false;
    a.beforeReport = async (status) => {
      if (status.kind !== 'image' || observed) return;
      expect(a.imageRequests).toEqual([
        { id: status.id, operation: 'presence', digest, session: a.imageSession },
      ]);
      if (outcome === 'unreadable')
        expect(status).toMatchObject({ phase: 'succeeded', result: { digest, presence: outcome } });
      if (outcome === 'mismatch') {
        expect(status).toMatchObject({
          phase: 'succeeded',
          result: { digest: `sha256:${'e'.repeat(64)}`, presence: 'present' },
        });
        expect(digest).not.toBe(`sha256:${'e'.repeat(64)}`);
      }
      if (outcome === 'unknown') expect(status.phase).toBe('unknown');
      if (outcome === 'deadline' || outcome === 'unsupported')
        expect(status).toMatchObject({
          phase: 'failed',
          cause:
            outcome === 'deadline' ? 'deadline_exceeded_before_start' : 'unsupported operation',
        });
      await synchronized(b);
      expect(await capacity()).toEqual([slot(additional, true, 0), slot(primary, true, 0)]);
      observed = true;
    };
    await synchronized(a);
    const fresh = await startTask(core, workspaceId, owner);
    const result = await endOfTask(core, a, fresh, owner);
    expect(observed).toBe(true);
    expect(result).toMatchObject({ status: 'failed', error: { code: 'worker_image_unavailable' } });
    expect(a.imageRequests).toHaveLength(1);
    expect(b.imageRequests).toEqual([]);
    for (const peer of [a, b]) {
      expect(peer.archiveLookups).toEqual([]);
      expect(peer.fetchedImages).toBe(0);
      expect(peer.turns).toHaveLength(0);
    }
  },
  120_000
);

// A-PRT-110/111. Only a Host that can take the pinned Turn can start its preparation.
it.each(['full', 'offline'] as const)(
  'lets younger work in the same Workspace use B while a pin waits on %s A',
  async (state) => {
    const { owner, workspaceId } = seed.team;
    const { a, b, core, capacity } = await openPair();
    await synchronized(a);
    const first = await startTask(core, workspaceId, owner);
    expect((await endOfTask(core, a, first, owner)).status).toBe('completed');
    const release = Promise.withResolvers<void>();
    try {
      if (state === 'full') {
        a.worker = async (turn) => {
          await turn.start();
          await release.promise;
          await turn.finish(COMPLETED);
        };
        await workerTurn(a, await startTask(core, workspaceId, owner));
        a.worker = completeTurn;
      } else {
        await a.disconnect();
      }
      await synchronized(b);
      const expected = [
        slot(additional, state === 'full', state === 'full' ? 1 : 0),
        slot(primary, true, 0),
      ];
      await expect.poll(capacity, observation).toEqual(expected);
      const before = a.imageRequests.length;
      const prior = a.turns.length;
      const pinned = await startTask(core, workspaceId, owner, first.threadId);
      await expect
        .poll(async () => (await readTask(core, pinned, owner)).startWait?.reason, observation)
        .toBe(state === 'full' ? 'host_places_in_use' : 'no_host_connected');
      const younger = await startTask(core, workspaceId, owner);
      expect((await endOfTask(core, b, younger, owner)).status).toBe('completed');
      expect(b.turns.map(({ lineage }) => lineage.turnId)).toEqual([younger.turnId]);
      expect(a.imageRequests).toHaveLength(before);
      expect(a.turns).toHaveLength(prior);
      expect((await readTask(core, pinned, owner)).completedAt).toBeNull();
      if (state === 'offline') await a.connect();
      release.resolve();
      expect((await endOfTask(core, a, pinned, owner)).status).toBe('completed');
      expect(a.turns.slice(prior).map(({ lineage }) => lineage.turnId)).toEqual([pinned.turnId]);
      expect(b.turns).toHaveLength(1);
    } finally {
      release.resolve();
    }
  },
  120_000
);
