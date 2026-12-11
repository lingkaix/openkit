// openkit-test-platform: posix
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { connect as connectHttp2, createServer as createHttp2Server } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { SandboxPhysicalStopResultSchema } from '@openkit/protocol';
import { Hono } from 'hono';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { AuthVariables } from '../auth/middleware.js';
import {
  createNanoHostTransportSessionAuthority,
  readNanoHostPhysicalConnectionContext,
} from '../auth/nanohost-transport-session.js';
import { createSchedulerAdmissionEntry } from '../scheduler-records.js';
import { readDataRootLayoutMarker } from '../storage/fs-layout.js';
import {
  openAdmittedTestNanoHost,
  readAdmittedTestNanoHost,
} from '../test-support/admitted-nanohost.js';
import { DEMO_THREAD_ID, DEMO_WORKSPACE_ID } from '../test-support/demo-store.js';
import { testEntityId } from '../test-support/entity-ids.js';
import { recordTestExecutionAttempt } from '../test-support/execution-attempt.js';
import { ensureLocalUser, FIXTURE_LOCAL_USER_ID } from '../test-support/local-user.js';
import { TEST_WORKER_RELEASE_IDENTITY } from '../test-support/release-identity.js';
import { schedulerFixtureInput } from '../test-support/scheduler-admissions.js';
import { TEST_CREATE_RECEIPT_STORE_ID } from '../test-support/stock-nanohost-peer.js';
import {
  createTestCoreDb,
  createTestStore,
  disposeTestStore,
  shutdownTestStoreWorker,
} from '../test-support/store.js';
import { readSandboxParticipantObservation } from '../test-support/u2-participant-observations.js';
import { recordWorkspaceOwnerMembership } from '../test-support/workspace-membership.js';
import { createNanoHostEffectRequest } from './nanohost-effect-identity.js';
import { getNanoHostRuntimeTarget } from './nanohost-runtime-target-records.js';
import {
  createNanoHostSessionDispatch,
  registerNanoHostSessionEffectRoutes,
  registerNanoHostSessionSemanticRoutes,
} from './nanohost-session-dispatch.js';
import {
  getWorkerBackendSession,
  recordWorkerBackendSessionMaterializing,
} from './worker-backend-sessions.js';

const HEPOCH_ONE = 'hepoch_019af584-0001-7abc-8123-456789abcdef';
const HEPOCH_TWO = 'hepoch_019af584-0002-7abc-8123-456789abcdef';
const INCARNATION = 'sbxi_019af584-1234-7abc-8123-456789abcdef';
const SANDBOX_ID = 'nh-keplbp5c6sa3ohuf';
const WORKSPACE_GENERATION = 7;
const STALE_WORKSPACE_GENERATION = 6;
const PARTICIPANT_A = 'sp_019af584-1000-7abc-8123-456789abcdef';
const PARTICIPANT_B = 'sp_019af584-1001-7abc-8123-456789abcdef';
const AGENT_SESSION_A = 'as_019af584-1000-7abc-8123-456789abcdef';
const AGENT_SESSION_B = 'as_019af584-1001-7abc-8123-456789abcdef';
const RUN_A = 'run_019af584-1000-7abc-8123-456789abcdef';
const RUN_B = 'run_019af584-1001-7abc-8123-456789abcdef';
const ATTACHMENT_GENERATION = 3;
const LAUNCH_PATH = '/api/nanohost/transport/effects/participant.launch';
const CLOSE_PATH = '/api/nanohost/transport/effects/participant.close';
const EXEC_PATH = '/api/nanohost/transport/effects/participant.exec';
const CENSUS_PATH = '/api/nanohost/transport/effects/participant.census';

const u2Red = it.fails;

function participantIdentity(participant: 'A' | 'B') {
  const suffix = participant === 'A' ? 'a101' : 'b202';
  const ordinal = participant === 'A' ? '1000' : '1001';
  return {
    agentId: 'agent_codex_host',
    agentSessionId: participant === 'A' ? AGENT_SESSION_A : AGENT_SESSION_B,
    attachmentGeneration: ATTACHMENT_GENERATION,
    dbGeneration: WORKSPACE_GENERATION,
    exposureDigest: `sha256:${createHash('sha256').update(`u2-exposure-${participant}`).digest('hex')}`,
    goalId: null,
    incarnationId: INCARNATION,
    participantId: participant === 'A' ? PARTICIPANT_A : PARTICIPANT_B,
    physicalGroupId: `pg-u2-${suffix}`,
    principalId: FIXTURE_LOCAL_USER_ID,
    role: 'worker',
    runOccurrenceId: participant === 'A' ? RUN_A : RUN_B,
    sandboxId: SANDBOX_ID,
    sharingGroup: `share-u2-${participant.toLowerCase()}`,
    taskId: null,
    threadId: DEMO_THREAD_ID,
    turnId: `tu_019af584-${ordinal}-7abc-8123-456789abcdef`,
    volumeGeneration: 1,
    volumeId: 'volume-u2-shared',
    workspaceId: DEMO_WORKSPACE_ID,
  };
}

function participantCensus(overrides: Record<string, unknown> = {}) {
  return {
    censuses: [
      {
        incarnationId: INCARNATION,
        membershipRevision: 2,
        participants: [
          { ...participantIdentity('A'), state: 'claimed' },
          { ...participantIdentity('B'), state: 'claimed' },
        ],
        physicalProcessGroups: [`pg-u2-a101`, `pg-u2-b202`],
        sandboxId: SANDBOX_ID,
        unattributedActivity: [],
      },
    ],
    ...overrides,
  };
}

function participantCommand(
  participant: 'A' | 'B',
  operation: 'launch' | 'close' | 'exec',
  requestOrdinal: number,
  extras: Record<string, unknown> = {}
) {
  const identity = participantIdentity(participant);
  const input = {
    ...identity,
    ...(operation === 'exec'
      ? {
          callId: `call-u2-${participant.toLowerCase()}-${requestOrdinal}`,
          argv: ['/bin/sh', '-c', `printf ${participant} >> /workspace/u2-io`],
        }
      : {}),
    ...extras,
  };
  const requestId = createHash('sha256')
    .update(JSON.stringify([operation, input, requestOrdinal]))
    .digest('hex');
  return { input, requestId };
}

async function createU2TransportFixture(initialCensus: Record<string, unknown> = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'openkit-u2-transport-'));
  const coreDb = createTestCoreDb(dataRoot);
  createTestStore({ dataRoot });
  const nativeStorage = await openAdmittedTestNanoHost(coreDb);
  ensureLocalUser(coreDb);
  recordWorkspaceOwnerMembership({
    coreDb,
    workspaceId: DEMO_WORKSPACE_ID,
    ownerUserId: FIXTURE_LOCAL_USER_ID,
  });
  const target = {
    deploymentId: readDataRootLayoutMarker(dataRoot).deploymentId,
    identityId: 'nanohost-u2',
    targetId: 'nanohost-u2',
  };
  let authority = createNanoHostTransportSessionAuthority();
  let dispatch = createNanoHostSessionDispatch({
    coreDb,
    nativeStorage,
    sessionAuthority: authority,
  });
  let listener: ReturnType<typeof getRequestListener>;
  let physical: object | undefined;
  let generation = 0;
  let client: ReturnType<typeof connectHttp2>;

  const server = createHttp2Server((request, response) => {
    if (!physical) {
      physical = readNanoHostPhysicalConnectionContext(request)!;
      authority.admit({
        connectionGeneration: generation,
        identityId: target.identityId,
        physicalConnection: physical,
      });
    }
    void listener(request, response);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing U2 transport address.');
  const origin = `http://127.0.0.1:${address.port}`;

  onTestFinished(async () => {
    client?.destroy();
    if (server.listening) {
      server.close();
      await once(server, 'close');
    }
    await shutdownTestStoreWorker();
    await disposeTestStore(dataRoot, coreDb);
  });

  const post = async (path: string, body: unknown, conn = client) => {
    const stream = conn.request({
      ':method': 'POST',
      ':path': path,
      'content-type': 'application/json',
    });
    const response = once(stream, 'response');
    stream.end(JSON.stringify(body));
    const [headers] = await response;
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    return { status: headers[':status'], body: Buffer.concat(chunks).toString() };
  };

  async function allocateGeneration() {
    const allocated = await import('../storage/nanohost-transport-owner.js').then((owner) =>
      owner.transitionAdmittedNanoHostRuntimeTarget(nativeStorage.value, {
        kind: 'allocate',
        ...target,
        observedAt: new Date().toISOString(),
      })
    );
    if (allocated.state !== 'ready' || !allocated.value) {
      throw new Error('Failed to allocate RuntimeTarget generation.');
    }
    return allocated.value.connectionGeneration;
  }

  const boot = async (physicalEpoch = HEPOCH_ONE, census: Record<string, unknown> = {}) => {
    client?.destroy();
    authority = createNanoHostTransportSessionAuthority();
    dispatch = createNanoHostSessionDispatch({
      coreDb,
      nativeStorage,
      sessionAuthority: authority,
    });
    physical = undefined;
    generation = await allocateGeneration();
    const app = new Hono<{ Variables: AuthVariables }>();
    registerNanoHostSessionSemanticRoutes({
      releaseIdentity: TEST_WORKER_RELEASE_IDENTITY,
      app,
      coreDb,
      dispatch,
      nanoHostConfig: target,
      nativeStorage,
    });
    registerNanoHostSessionEffectRoutes({ app, dispatch });
    listener = getRequestListener(app.fetch);
    client = connectHttp2(origin);
    return post('/api/nanohost/transport/session/readiness', {
      physicalEpoch,
      receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
      ...census,
    });
  };

  const first = await boot(HEPOCH_ONE, initialCensus);
  expect(first).toEqual({ status: 204, body: '' });

  const leaseId = testEntityId('attempt', 'u2_lease');
  const packageSnapshotId = 'aepsnap_u2';
  const backendSessionId = `${INCARNATION}-${createHash('sha256').update(packageSnapshotId).digest('hex').slice(0, 16)}`;
  const entry = createSchedulerAdmissionEntry(coreDb, {
    backendId: 'nanohost',
    triggerActor: { kind: 'user', id: FIXTURE_LOCAL_USER_ID },
    profileRef: 'profile_worker',
    queueEntryId: 'queue_u2_participant',
    requestedAgentId: 'agent_codex_host',
    threadId: DEMO_THREAD_ID,
    turnId: 'tu_019af584-0000-7abc-8123-456789abcdef',
    inputRef: schedulerFixtureInput(
      DEMO_WORKSPACE_ID,
      'tu_019af584-0000-7abc-8123-456789abcdef',
      'U2 participant witness turn'
    ),
    workspaceId: DEMO_WORKSPACE_ID,
    now: () => '2026-07-15T00:00:01.000Z',
  });
  recordTestExecutionAttempt(coreDb, {
    entry,
    attemptId: leaseId,
    agentSessionId: AGENT_SESSION_A,
    inputRef: packageSnapshotId,
    bindingRef: 'lease-binding:u2',
    sessionCompatibilityKey: 'fixture-u2',
    now: () => '2026-07-15T00:00:02.000Z',
  });
  await recordWorkerBackendSessionMaterializing(coreDb, {
    backendLineage: { kind: 'reference', imageRef: 'worker:test' },
    backendVersion: '0.0.99',
    identity: {
      agentSessionId: AGENT_SESSION_A,
      backendKind: 'openshell',
      backendSessionId,
      deploymentId: target.deploymentId,
      packageSnapshotId,
      runtimeTargetId: target.targetId,
      stagingDirectoryRef: `server/runtime/worker-backend-sessions/${packageSnapshotId}`,
      transientProviderInstanceId: null,
    },
    lineage: {
      threadId: DEMO_THREAD_ID,
      turnId: 'tu_019af584-0000-7abc-8123-456789abcdef',
      workspaceId: DEMO_WORKSPACE_ID,
    },
    now: () => '2026-07-15T00:00:03.000Z',
    sandboxBindingRef: 'lease-binding:u2',
  });
  const current = readAdmittedTestNanoHost(coreDb, (sqlite) =>
    getWorkerBackendSession({ sqlite }, leaseId)
  );
  if (!current) throw new Error('U2 backend session fixture is absent.');
  await nativeStorage.value.owner.backendSession({
    kind: 'transition',
    fromState: current.state,
    attemptId: leaseId,
    toState: 'cleanup-pending',
  });

  return {
    boot,
    coreDb,
    dispatch,
    generation: () => generation,
    leaseId,
    post,
    target,
    async replaceWorker(physicalEpoch = HEPOCH_ONE, census: Record<string, unknown> = {}) {
      await authority.closePhysicalConnection(physical!);
      client.destroy();
      physical = undefined;
      generation = await allocateGeneration();
      client = connectHttp2(origin);
      return post('/api/nanohost/transport/session/readiness', {
        physicalEpoch,
        receiptStoreId: TEST_CREATE_RECEIPT_STORE_ID,
        ...census,
      });
    },
    snapshotRows() {
      const observation = readSandboxParticipantObservation(coreDb);
      return { participants: observation.rows, tablePresent: observation.tablePresent };
    },
    queueParticipantEffect(
      operation:
        | 'participant.launch'
        | 'participant.close'
        | 'participant.exec'
        | 'participant.census',
      input: Readonly<Record<string, unknown>>
    ) {
      const request = createNanoHostEffectRequest(
        { backendSessionId, packageSnapshotId },
        leaseId,
        operation as never,
        input
      );
      const settlement = dispatch.effect(request);
      void settlement.catch(() => undefined);
      return { input: request.input, requestId: request.requestId!, settlement };
    },
    queueDelete() {
      const deleteRequest = createNanoHostEffectRequest(
        { backendSessionId, packageSnapshotId },
        leaseId,
        'sandbox.delete',
        { incarnationId: INCARNATION, sandboxId: SANDBOX_ID }
      );
      return dispatch.effect(deleteRequest);
    },
  };
}

describe('U2 participant identity and member/whole stop witnesses', () => {
  u2Red(
    '[P1] N=2 original participant census evidence survives Host worker and Epoch replacement (#1053)',
    async () => {
      const fixture = await createU2TransportFixture();
      const census = participantCensus();
      const workerReplacement = await fixture.replaceWorker(HEPOCH_ONE, census);
      expect(
        workerReplacement.status,
        `same-Epoch worker replacement must accept the exact participant census, got ${workerReplacement.status}: ${workerReplacement.body}`
      ).toBe(204);
      const beforeEpoch = fixture.snapshotRows();
      expect(beforeEpoch.tablePresent).toBe(true);
      expect(beforeEpoch.participants).toHaveLength(2);

      const missingB = participantCensus({
        censuses: [
          {
            ...participantCensus().censuses[0],
            participants: [{ ...participantIdentity('A'), state: 'claimed' }],
            physicalProcessGroups: ['pg-u2-a101'],
          },
        ],
      });
      const mismatch = await fixture.replaceWorker(HEPOCH_ONE, missingB);
      expect(
        mismatch.status,
        'a census missing original member B must be refused or quarantined'
      ).toBeGreaterThanOrEqual(400);
      expect(fixture.snapshotRows().participants).toEqual(beforeEpoch.participants);

      const epochReplacement = await fixture.replaceWorker(HEPOCH_TWO, { censuses: [] });
      expect(
        epochReplacement.status,
        `Epoch replacement must retain original census evidence without rewriting it as live membership, got ${epochReplacement.status}: ${epochReplacement.body}`
      ).toBe(204);
      expect(fixture.snapshotRows().participants).toEqual(beforeEpoch.participants);
    }
  );

  u2Red(
    '[P2-J1/J2] N=2 member close fences only A while B retains I/O on the same attachment (#1053)',
    async () => {
      const fixture = await createU2TransportFixture();
      const launchA = participantCommand('A', 'launch', 1);
      const launchB = participantCommand('B', 'launch', 2);
      for (const body of [launchA.input, launchB.input]) {
        const queued = fixture.queueParticipantEffect('participant.launch', body);
        const polled = await fixture.post(LAUNCH_PATH, {});
        expect(polled.status).toBe(200);
        expect(JSON.parse(polled.body)).toMatchObject({
          participantId: body.participantId,
          requestId: queued.requestId,
        });
      }

      const closeA = participantCommand('A', 'close', 3, { closeRef: 'close-u2-a' });
      const closeQueued = fixture.queueParticipantEffect('participant.close', closeA.input);
      expect((await fixture.post(CLOSE_PATH, {})).status).toBe(200);
      const closeAck = {
        requestId: closeQueued.requestId,
        participantId: PARTICIPANT_A,
        physicalGroupId: 'pg-u2-a101',
        state: 'closed',
        proofKind: 'exact-member',
        dbGeneration: WORKSPACE_GENERATION,
        attachmentGeneration: ATTACHMENT_GENERATION,
      };
      expect((await fixture.post(`${CLOSE_PATH}/result`, closeAck)).status).toBe(204);
      const replacement = await fixture.replaceWorker(HEPOCH_ONE, participantCensus());
      expect(
        replacement.status,
        `the replacement stop worker must retain the original member census, got ${replacement.status}: ${replacement.body}`
      ).toBe(204);

      const execB = participantCommand('B', 'exec', 4);
      const execQueued = fixture.queueParticipantEffect('participant.exec', execB.input);
      const execPolled = await fixture.post(EXEC_PATH, {});
      expect(execPolled.status).toBe(200);
      expect(JSON.parse(execPolled.body).requestId).toBe(execQueued.requestId);
      const rows = fixture.snapshotRows();
      expect(rows.participants).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ participant_id: PARTICIPANT_A, state: 'disposed' }),
          expect.objectContaining({ participant_id: PARTICIPANT_B, state: 'claimed' }),
        ])
      );
      const observed = rows.participants[0] as Record<string, unknown> | undefined;
      expect(observed?.physical_group_id).not.toBe(observed?.attachment_generation);
    }
  );

  u2Red(
    '[P2-J1/P3] a late or foreign launch or exec for closed member A is refused and changes nothing (#1053)',
    async () => {
      const fixture = await createU2TransportFixture();
      const closeA = participantCommand('A', 'close', 1, { closeRef: 'close-u2-a' });
      fixture.queueParticipantEffect('participant.close', closeA.input);
      expect((await fixture.post(CLOSE_PATH, {})).status).toBe(200);
      const before = fixture.snapshotRows().participants;

      const lateLaunch = participantCommand('A', 'launch', 2, { launchRef: 'late-a' });
      const foreignExec = participantCommand('B', 'exec', 3, {
        participantId: PARTICIPANT_A,
        physicalGroupId: 'pg-foreign',
      });
      expect(
        () => fixture.queueParticipantEffect('participant.launch', lateLaunch.input),
        'late launch for closed A must be refused before Host mutation'
      ).toThrow();
      expect(
        () => fixture.queueParticipantEffect('participant.exec', foreignExec.input),
        'foreign exec attribution for closed A must be refused before Host mutation'
      ).toThrow();
      expect((await fixture.post(LAUNCH_PATH, {})).status).not.toBe(200);
      expect((await fixture.post(EXEC_PATH, {})).status).not.toBe(200);
      expect(fixture.snapshotRows().participants).toEqual(before);
    }
  );

  u2Red(
    '[P1/S7] an unassigned descendant escalates to whole-ingress quarantine (#1053)',
    async () => {
      const fixture = await createU2TransportFixture();
      const census = participantCensus({
        censuses: [
          {
            ...participantCensus().censuses[0],
            unattributedActivity: [
              {
                physicalGroupId: 'pg-unassigned-child',
                observedExec: '/bin/sh -c echo foreign',
                parentPhysicalGroupId: 'pg-u2-a101',
              },
            ],
          },
        ],
      });
      const readiness = await fixture.replaceWorker(HEPOCH_ONE, census);
      expect(
        readiness.status,
        `unassigned descendant must be reported as a census discrepancy, got ${readiness.status}`
      ).toBeGreaterThanOrEqual(400);

      const joinB = participantCommand('B', 'exec', 1);
      expect(
        () => fixture.queueParticipantEffect('participant.exec', joinB.input),
        'member ingress must freeze while the whole incarnation is quarantined'
      ).toThrow();
      expect((await fixture.post(EXEC_PATH, {})).status).not.toBe(200);
      const target = readAdmittedTestNanoHost(fixture.coreDb, (sqlite) =>
        getNanoHostRuntimeTarget({ sqlite }, fixture.target.targetId)
      );
      expect(target?.physicalEpoch).toBe(HEPOCH_ONE);
    }
  );

  u2Red(
    '[P3-B4] a participant ACK carrying a stale Workspace generation is refused and changes nothing (#1053)',
    async () => {
      const fixture = await createU2TransportFixture();
      const launchA = participantCommand('A', 'launch', 1);
      const launchQueued = fixture.queueParticipantEffect('participant.launch', launchA.input);
      const launchPolled = await fixture.post(LAUNCH_PATH, {});
      expect(launchPolled.status).toBe(200);
      expect(JSON.parse(launchPolled.body).requestId).toBe(launchQueued.requestId);
      const before = fixture.snapshotRows().participants;
      const staleAck = {
        requestId: launchQueued.requestId,
        participantId: PARTICIPANT_A,
        state: 'launched',
        dbGeneration: STALE_WORKSPACE_GENERATION,
        acceptedDbGeneration: WORKSPACE_GENERATION,
        attachmentGeneration: ATTACHMENT_GENERATION,
        physicalGroupId: 'pg-u2-a101',
      };
      const stale = await fixture.post(`${LAUNCH_PATH}/result`, staleAck);
      expect(
        stale.status,
        `stale-generation participant ACK must be refused, got HTTP ${stale.status}: ${stale.body}`
      ).toBeGreaterThanOrEqual(400);
      expect(fixture.snapshotRows().participants).toEqual(before);

      const currentAck = { ...staleAck, dbGeneration: WORKSPACE_GENERATION };
      const current = await fixture.post(`${LAUNCH_PATH}/result`, currentAck);
      expect(current.status, 'current-generation positive control must remain admissible').toBe(
        204
      );
    }
  );

  u2Red(
    '[P2-S12/S13] exact whole census controls whole stop; count equality is not proof (#1053)',
    async () => {
      const fixture = await createU2TransportFixture();
      const censusInput = {
        incarnationId: INCARNATION,
        membershipRevision: 2,
        originalMemberSet: [PARTICIPANT_A, PARTICIPANT_B],
      };
      fixture.queueParticipantEffect('participant.census', censusInput);
      const censusPoll = await fixture.post(CENSUS_PATH, {});
      expect(censusPoll.status).toBe(200);
      expect(JSON.parse(censusPoll.body)).toMatchObject(censusInput);

      const foreignOnly = await fixture.post(`${CENSUS_PATH}/result`, {
        requestId: createHash('sha256').update('whole-census-foreign').digest('hex'),
        incarnationId: INCARNATION,
        membershipRevision: 2,
        participants: [
          {
            participantId: 'sp_019af584-9999-7abc-8123-456789abcdef',
            physicalGroupId: 'pg-foreign',
          },
          participantIdentity('B'),
        ],
        state: 'censused',
      });
      expect(
        foreignOnly.status,
        'same-count foreign membership must not prove the original census'
      ).toBeGreaterThanOrEqual(400);

      const exact = await fixture.post(`${CENSUS_PATH}/result`, {
        requestId: createHash('sha256').update('whole-census-exact').digest('hex'),
        incarnationId: INCARNATION,
        membershipRevision: 2,
        participants: [
          { ...participantIdentity('A'), state: 'claimed' },
          { ...participantIdentity('B'), state: 'claimed' },
        ],
        unattributedActivity: [],
        state: 'censused',
      });
      expect(exact.status, 'exact original member set is the positive whole-census control').toBe(
        204
      );
    }
  );

  it('[P3] exact stop receipts keep process identity separate from attachment identity (green control)', () => {
    const valid = {
      requestId: 'a'.repeat(64),
      state: 'deleted',
      proofKind: 'exact',
      incarnationId: INCARNATION,
      sandboxId: SANDBOX_ID,
      originPhysicalEpoch: HEPOCH_ONE,
      observingPhysicalEpoch: HEPOCH_ONE,
    };
    expect(SandboxPhysicalStopResultSchema.safeParse(valid).success).toBe(true);
    expect(
      SandboxPhysicalStopResultSchema.safeParse({ ...valid, attachmentGeneration: 'pg-u2-a101' })
        .success,
      'an attachment generation must not be admitted as physical stop proof'
    ).toBe(false);
    expect(
      SandboxPhysicalStopResultSchema.safeParse({ ...valid, incarnationId: 'pg-u2-a101' }).success,
      'a process-group value must not be accepted as incarnation identity'
    ).toBe(false);
  });
});
