import { createHash } from 'node:crypto';

import type { WorkerCanonicalEventRecord, WorkerLineage } from '@openkit/worker-protocol';
import { describe, expect, it, vi } from 'vitest';
import { workerHeartbeatTick } from './control-client.js';
import { WorkerControlClient, WorkerControlError, type WorkerControlFetch } from './index.js';
import { LIFECYCLE_DEFAULTS, LifecycleDeadline } from './lifecycle-deadline.js';

const lineage: WorkerLineage = {
  launchId: 'launch_00000000-0000-750f-a81e-1cbfbea96819',
  packageSnapshotId: 'pkg_snapshot_1',
  requestId: 'req_control_1',
  threadId: 'th_00000000-0000-7000-8000-000000000001',
  turnId: 'tu_00000000-0000-77e3-bfde-66477d556f64',
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
};

/**
 * Creates a fake fetch implementation that records requests and returns queued responses.
 *
 * @param responses Responses returned for successive calls.
 * @returns Fake fetch function and captured requests.
 */
function createFetchFixture(
  responses: Array<{ body?: unknown; ok?: boolean; status?: number; text?: string }>
): {
  fetch: WorkerControlFetch;
  requests: Array<{ body: unknown; headers: Record<string, string>; url: string }>;
} {
  const requests: Array<{ body: unknown; headers: Record<string, string>; url: string }> = [];
  const fetch: WorkerControlFetch = async (url, init) => {
    requests.push({
      body: JSON.parse(String(init?.body ?? '{}')) as unknown,
      headers: Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([key, value]) => [
          key.toLowerCase(),
          value,
        ])
      ),
      url,
    });
    const response = responses.shift() ?? { body: {}, ok: true, status: 200 };

    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      text: async () => response.text ?? JSON.stringify(response.body ?? null),
    };
  };

  return { fetch, requests };
}

const heartbeatAck = { accepted: true, diagnostics: [], schemaVersion: 2 } as const;

/** One artifact notice used where a test needs an ordinary non-heartbeat request. */
const notice = {
  artifact: { path: '/openkit/artifacts/report.md', title: 'Worker report' },
  sequence: 1,
};

describe('WorkerControlClient', () => {
  it('strips additive acknowledgement fields before returning the accepted result', async () => {
    const fixture = createFetchFixture([
      {
        body: {
          schemaVersion: 2,
          accepted: true,
          diagnostics: [{ code: 'ok', message: 'accepted', futureNote: true }],
          futureNote: 'ignored',
        },
      },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage,
      token: 'control',
      fetch: fixture.fetch,
    });
    await expect(
      client.recordFinalStatus({ sequence: 1, status: 'completed', stopReason: 'completed' })
    ).resolves.toEqual({
      schemaVersion: 2,
      accepted: true,
      diagnostics: [{ code: 'ok', message: 'accepted' }],
    });
  });

  it('contains throwing recorder callbacks without changing heartbeat transport outcomes', async () => {
    const fixture = createFetchFixture([
      { body: heartbeatAck },
      { ok: false, status: 403, body: { code: 'worker_control_lease_not_live' } },
    ]);
    const recordLifecycleFact = vi.fn(() => {
      throw new Error('recorder fault');
    });
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage,
      token: 'control',
      fetch: fixture.fetch,
      recordLifecycleFact,
    });
    await expect(client.recordHeartbeat({ status: 'starting' })).resolves.toEqual(heartbeatAck);
    await expect(client.recordHeartbeat({ status: 'running' })).rejects.toMatchObject({
      code: 'worker_control_lease_not_live',
    });
    expect(fixture.requests).toHaveLength(2);
    expect(recordLifecycleFact).toHaveBeenCalledTimes(4);
  });

  it('sends heartbeat and artifact notices with sandbox bearer lineage', async () => {
    const { fetch, requests } = createFetchFixture([
      { body: heartbeatAck },
      { body: { artifact: { artifactId: 'worker-artifact-1' } } },
    ]);
    const client = new WorkerControlClient({
      fetch,
      lineage,
      token: 'token_control_1',
      baseUrl: '/worker-control',
    });

    await client.recordHeartbeat({ message: 'Worker running.', status: 'running' });
    await client.recordArtifactNotice({
      artifact: {
        mediaType: 'text/markdown',
        path: '/openkit/artifacts/report.md',
        title: 'Worker report',
      },
      sequence: 2,
    });

    expect(requests).toEqual([
      expect.objectContaining({
        body: {
          body: {
            message: 'Worker running.',
            processKeyHash: expect.any(String),
            status: 'running',
          },
          lineage,
          operation: 'heartbeat',
          schemaVersion: 2,
          sequence: 0,
        },
        headers: expect.objectContaining({ authorization: 'Bearer token_control_1' }),
        url: '/worker-control/heartbeat',
      }),
      expect.objectContaining({
        body: expect.objectContaining({
          artifact: expect.objectContaining({ title: 'Worker report' }),
          lineage,
          sequence: 2,
        }),
        headers: expect.objectContaining({ authorization: 'Bearer token_control_1' }),
        url: '/worker-control/artifacts',
      }),
    ]);
  });

  it('appends canonical events with sandbox bearer lineage', async () => {
    const { fetch, requests } = createFetchFixture([
      { body: { accepted: true, diagnostics: [], nextExpectedSequence: 4, schemaVersion: 2 } },
    ]);
    const client = new WorkerControlClient({
      fetch,
      lineage,
      token: 'token_control_1',
      baseUrl: '/worker-control',
    });
    const record: WorkerCanonicalEventRecord = {
      event: {
        data: {
          delta: 'hello',
          itemId: 'candidate_item_1',
        },
        type: 'item.delta',
      },
      kind: 'event',
      lineage,
      schemaVersion: 1,
      sequence: 3,
    };

    await expect(client.appendEvent(record)).resolves.toMatchObject({
      accepted: true,
      nextExpectedSequence: 4,
    });
    expect(requests).toEqual([
      expect.objectContaining({
        body: { lineage, record },
        headers: expect.objectContaining({ authorization: 'Bearer token_control_1' }),
        url: '/worker-control/events/append',
      }),
    ]);
  });

  it.each([
    {
      expectedCode: 'worker_control_invalid_response',
      label: 'an empty response',
      response: { text: '' },
    },
    {
      expectedCode: 'worker_control_invalid_response',
      label: 'an empty object',
      response: { body: {} },
    },
    {
      expectedCode: 'worker_control_invalid_response',
      label: 'malformed JSON',
      response: { text: '{' },
    },
    {
      expectedCode: 'worker_control_not_accepted',
      label: 'an explicit rejection',
      response: { body: { accepted: false, diagnostics: [], schemaVersion: 2 } },
    },
  ])('rejects canonical event append with $label', async ({ expectedCode, response }) => {
    const { fetch, requests } = createFetchFixture([response]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch,
      lineage,
      token: 'token_control_1',
    });
    const record: WorkerCanonicalEventRecord = {
      event: {
        data: { status: 'running' },
        type: 'worker.heartbeat',
      },
      kind: 'event',
      lineage,
      schemaVersion: 1,
      sequence: 3,
    };

    await expect(client.appendEvent(record)).rejects.toMatchObject({
      code: expectedCode,
      status: 200,
    });
    expect(requests).toHaveLength(1);
  });

  it('accepts only an omission ACK bound to the exact observation sequence', async () => {
    const acknowledgement = {
      accepted: false,
      diagnostics: [{ code: 'observation_limit_reached', message: 'Observation omitted.' }],
      nextExpectedSequence: 4,
      schemaVersion: 2,
    };
    const { fetch } = createFetchFixture([
      { body: acknowledgement },
      { body: { ...acknowledgement, nextExpectedSequence: 5 } },
      { body: acknowledgement },
    ]);
    const client = new WorkerControlClient({
      fetch,
      lineage,
      token: 'token_control_1',
      baseUrl: '/worker-control',
    });
    const observation: WorkerCanonicalEventRecord = {
      kind: 'event',
      lineage,
      schemaVersion: 1,
      sequence: 3,
      event: {
        type: 'observation.recorded',
        data: {
          observationId: 'obs_omitted',
          sourceRef: 'source_test',
          sourceSequence: 0,
          observedAt: '2026-10-21T00:00:00.000Z',
          fact: { kind: 'origin', runtimeOriginRef: null, phase: 'completed' },
          content: { state: 'not-applicable' },
        },
      },
    };
    await expect(client.appendEvent(observation)).resolves.toEqual(acknowledgement);
    await expect(client.appendEvent(observation)).rejects.toMatchObject({
      code: 'worker_control_not_accepted',
    });
    await expect(
      client.appendEvent({
        ...observation,
        event: { type: 'worker.heartbeat', data: { status: 'running' } },
      })
    ).rejects.toMatchObject({ code: 'worker_control_not_accepted' });
  });

  it('posts final status as a canonical control envelope', async () => {
    const { fetch, requests } = createFetchFixture([
      { body: { accepted: true, diagnostics: [], nextExpectedSequence: 5, schemaVersion: 2 } },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch,
      lineage,
      token: 'token_control_1',
    });
    client.enablePostLaunchRecovery();

    await expect(
      client.recordFinalStatus({
        diagnostics: { stderr: 'Product-safe failure summary.' },
        evidenceManifestDigests: { runtime: 'sha256:runtime' },
        sequence: 4,
        status: 'failed',
        stopReason: 'Codex process exited with code 7.',
      })
    ).resolves.toMatchObject({ accepted: true, nextExpectedSequence: 5 });
    expect(requests).toEqual([
      {
        body: {
          body: {
            diagnostics: { stderr: 'Product-safe failure summary.' },
            evidenceManifestDigests: { runtime: 'sha256:runtime' },
            status: 'failed',
            stopReason: 'Codex process exited with code 7.',
          },
          lineage,
          operation: 'final_status',
          schemaVersion: 2,
          sequence: 4,
        },
        headers: {
          authorization: 'Bearer token_control_1',
          'content-type': 'application/json',
        },
        url: '/worker-control/final-status',
      },
    ]);
  });

  it.each([
    {
      expectedCode: 'worker_control_invalid_response',
      label: 'an empty response',
      response: { text: '' },
    },
    {
      expectedCode: 'worker_control_invalid_response',
      label: 'an empty object',
      response: { body: {} },
    },
    {
      expectedCode: 'worker_control_invalid_response',
      label: 'malformed JSON',
      response: { text: '{' },
    },
    {
      expectedCode: 'worker_control_not_accepted',
      label: 'an explicit rejection',
      response: { body: { accepted: false, diagnostics: [], schemaVersion: 2 } },
    },
  ])('rejects final status delivery with $label', async ({ expectedCode, response }) => {
    const { fetch, requests } = createFetchFixture([response, response, response]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch,
      lineage,
      token: 'token_control_1',
    });
    client.enablePostLaunchRecovery();

    await expect(
      client.recordFinalStatus({
        sequence: 4,
        status: 'completed',
        stopReason: 'completed',
      })
    ).rejects.toMatchObject({ code: expectedCode, status: 200 });
    expect(requests).toHaveLength(1);
  });

  it('retries an ambiguous final status failure with the exact same envelope', async () => {
    vi.useFakeTimers();
    const requests: string[] = [];
    const ambiguousFailure = new TypeError('socket closed after request write');
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async (_url, init) => {
        requests.push(init.body);
        if (requests.length === 1) {
          throw ambiguousFailure;
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              accepted: true,
              diagnostics: [],
              nextExpectedSequence: 5,
              schemaVersion: 2,
            }),
        };
      },
      lineage,
      token: 'token_control_1',
    });
    client.enablePostLaunchRecovery();

    try {
      const delivery = client.recordFinalStatus({
        sequence: 4,
        status: 'completed',
        stopReason: 'completed',
      });
      await vi.advanceTimersByTimeAsync(250);

      await expect(delivery).resolves.toMatchObject({ accepted: true, nextExpectedSequence: 5 });
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not retry a definitive final status conflict', async () => {
    const { fetch, requests } = createFetchFixture([
      {
        body: { code: 'worker_control_final_status_conflict', message: 'Payload changed.' },
        ok: false,
        status: 409,
      },
      { body: { accepted: true, diagnostics: [], schemaVersion: 2 } },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch,
      lineage,
      token: 'token_control_1',
    });
    client.enablePostLaunchRecovery();

    await expect(
      client.recordFinalStatus({
        sequence: 4,
        status: 'completed',
        stopReason: 'completed',
      })
    ).rejects.toThrow('worker_control_final_status_conflict');
    expect(requests).toHaveLength(1);
  });

  it('does not start a request after the supervisor signal is already aborted', async () => {
    const controller = new AbortController();
    const abortReason = new Error('supervisor already stopped');
    let fetchCalls = 0;
    controller.abort(abortReason);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async () => {
        fetchCalls += 1;
        return { ok: true, status: 200, text: async () => '{}' };
      },
      lineage,
      token: 'token_control_1',
    });

    await expect(client.recordArtifactNotice(notice, controller.signal)).rejects.toBe(abortReason);
    expect(fetchCalls).toBe(0);
  });

  it('raises product-safe errors for rejected control requests', async () => {
    const { fetch } = createFetchFixture([
      {
        body: { code: 'worker_control_unauthorized', message: 'Token rejected.' },
        ok: false,
        status: 401,
      },
    ]);
    const client = new WorkerControlClient({
      fetch,
      lineage,
      token: 'bad',
      baseUrl: '/worker-control',
    });

    await expect(client.recordHeartbeat({ status: 'running' })).rejects.toThrowError(
      'Worker control request failed: worker_control_unauthorized'
    );
  });

  it('retries a post-launch request timeout inside the shared outage budget', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    try {
      const client = new WorkerControlClient({
        baseUrl: '/worker-control',
        fetch: async () => {
          attempts += 1;
          if (attempts === 1) {
            return new Promise(() => undefined);
          }
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ accepted: true }),
          };
        },
        lineage,
        token: 'token_control_1',
      });
      client.enablePostLaunchRecovery();

      const pending = client.recordArtifactNotice(notice).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await vi.advanceTimersByTimeAsync(10_250);

      await expect(pending).resolves.toEqual({ value: { accepted: true } });
      expect(attempts).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not renew a pending event outage budget when independent heartbeats succeed', async () => {
    vi.useFakeTimers();
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const controller = new AbortController();
    const attempts: string[] = [];
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage,
      token: 'control-fixture',
      fetch: async (url, init) => {
        if (url.endsWith('/heartbeat')) {
          return { ok: true, status: 200, text: async () => JSON.stringify(heartbeatAck) };
        }
        attempts.push(init.body);
        return {
          ok: false,
          status: 503,
          text: async () => JSON.stringify({ code: 'worker_control_unavailable' }),
        };
      },
    });
    let outcome: unknown;
    let pending: Promise<void> | undefined;
    try {
      await client.recordHeartbeat({ status: 'starting' });
      client.enablePostLaunchRecovery();
      pending = client
        .appendEvent(
          {
            kind: 'event',
            lineage,
            schemaVersion: 1,
            sequence: 0,
            event: { type: 'worker.ready', data: {} },
          },
          controller.signal
        )
        .then(
          (value) => {
            outcome = { value };
          },
          (error: unknown) => {
            outcome = { error };
          }
        );
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toHaveLength(1);
      await client.recordHeartbeat({ status: 'running' });
      now = 300_001;
      await vi.advanceTimersByTimeAsync(250);
      await pending;
      expect(outcome).toMatchObject({
        error: { message: 'Worker control outage budget expired.' },
      });
      expect(attempts).toHaveLength(1);
    } finally {
      controller.abort();
      await pending;
      clock.mockRestore();
      vi.useRealTimers();
    }
  });

  it('reconnects with the same process key before replaying one blocked request', async () => {
    const requests: Array<{ body: Record<string, unknown>; path: string }> = [];
    let noticeAttempts = 0;
    let reconnected = false;
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async (url, init) => {
        const path = url;
        const body = JSON.parse(init.body) as Record<string, unknown>;

        requests.push({ body, path });
        if (path.endsWith('/heartbeat')) {
          if (body.sequence !== 0) {
            reconnected = true;
          }
          return { ok: true, status: 200, text: async () => JSON.stringify(heartbeatAck) };
        }
        noticeAttempts += 1;
        if (noticeAttempts <= 2) {
          return {
            ok: false,
            status: 503,
            text: async () =>
              JSON.stringify({
                code: 'worker_control_reconnect_required',
                diagnostics: [],
                message: 'Reconnect before retrying.',
                retryable: true,
              }),
          };
        }
        if (!reconnected) {
          return {
            ok: false,
            status: 409,
            text: async () => JSON.stringify({ code: 'request_replayed_before_reconnect' }),
          };
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ accepted: true }) };
      },
      lineage,
      token: 'token_control_1',
    });
    await client.recordHeartbeat({ status: 'starting' });
    client.enablePostLaunchRecovery();
    await expect(
      Promise.all([client.recordArtifactNotice(notice), client.recordArtifactNotice(notice)])
    ).resolves.toEqual([{ accepted: true }, { accepted: true }]);

    const [
      initial,
      firstNotice,
      secondNotice,
      reconnect,
      replayedFirstNotice,
      replayedSecondNotice,
    ] = requests;
    expect(requests.map(({ path }) => path)).toEqual([
      '/worker-control/heartbeat',
      '/worker-control/artifacts',
      '/worker-control/artifacts',
      '/worker-control/heartbeat',
      '/worker-control/artifacts',
      '/worker-control/artifacts',
    ]);
    expect(reconnect?.body).toMatchObject({ lineage, operation: 'heartbeat', sequence: 1 });
    expect(replayedFirstNotice?.body).toEqual(firstNotice?.body);
    expect(replayedSecondNotice?.body).toEqual(secondNotice?.body);
    const processKeyHash = (initial!.body.body as { processKeyHash?: unknown }).processKeyHash;
    const reconnectKey = reconnect?.body.reconnectKey;

    expect(processKeyHash).toEqual(expect.any(String));
    expect(reconnectKey).toEqual(expect.any(String));
    expect(
      createHash('sha256')
        .update(Buffer.from(String(reconnectKey), 'base64url'))
        .digest('base64url')
    ).toBe(processKeyHash);
  });

  it('keeps exact restart recovery available after the ordinary heartbeat window', async () => {
    let now = 0;
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const { fetch, requests } = createFetchFixture([
      { body: heartbeatAck },
      { body: heartbeatAck },
      { ok: false, status: 503, body: { code: 'worker_control_unavailable' } },
      { ok: false, status: 503, body: { code: 'worker_control_reconnect_required' } },
      { body: heartbeatAck },
      { body: heartbeatAck },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async (path, init) => {
        const response = await fetch(path, init);
        if (requests.length === 3) now = 31_000;
        return response;
      },
      lineage,
      token: 'token_control_1',
    });
    try {
      await client.recordHeartbeat({ status: 'starting' });
      client.enablePostLaunchRecovery();
      await client.recordHeartbeat({ status: 'running' });
      await client.recordHeartbeat({ status: 'running' });
      await client.recordHeartbeat({ status: 'running' });
      expect(requests.map(({ body }) => body)).toMatchObject([
        { sequence: 0 },
        { sequence: 1 },
        { sequence: 2 },
        { sequence: 2 },
        { sequence: 2, reconnectKey: expect.any(String) },
        { sequence: 3 },
      ]);
      expect(requests[2]?.body).toEqual(requests[3]?.body);
    } finally {
      clock.mockRestore();
    }
  });

  it('serializes reconnect proof behind an in-flight lease heartbeat without reusing its sequence', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heartbeatPending = false;
    const eventAttempted = Promise.withResolvers<void>();
    const reconnectEntered = Promise.withResolvers<void>();
    let reconnectAttempts = 0;
    let activeHeartbeats = 0;
    let maxActiveHeartbeats = 0;
    let reconnected = false;
    const acceptedSequences: number[] = [];
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage,
      token: 'control-fixture',
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        if (url.endsWith('/heartbeat')) {
          activeHeartbeats += 1;
          maxActiveHeartbeats = Math.max(maxActiveHeartbeats, activeHeartbeats);
          try {
            if (body.sequence === 1 && !body.reconnectKey) {
              heartbeatPending = true;
              await gate;
              return {
                ok: false,
                status: 503,
                text: async () => JSON.stringify({ code: 'worker_control_reconnect_required' }),
              };
            }
            if (body.reconnectKey) {
              reconnectAttempts += 1;
              reconnected = true;
            }
            expect(body.sequence).toBe(acceptedSequences.length);
            acceptedSequences.push(body.sequence);
            return { ok: true, status: 200, text: async () => JSON.stringify(heartbeatAck) };
          } finally {
            activeHeartbeats -= 1;
          }
        }
        eventAttempted.resolve();
        return reconnected
          ? {
              ok: true,
              status: 200,
              text: async () =>
                JSON.stringify({ accepted: true, diagnostics: [], schemaVersion: 2 }),
            }
          : {
              ok: false,
              status: 503,
              text: async () => JSON.stringify({ code: 'worker_control_reconnect_required' }),
            };
      },
    });
    const reconnectingClient = client as unknown as {
      reconnect(cause: unknown, signal?: AbortSignal): Promise<unknown>;
    };
    const reconnect = reconnectingClient.reconnect;
    reconnectingClient.reconnect = async (cause, signal) => {
      reconnectEntered.resolve();
      return reconnect.call(client, cause, signal);
    };
    await client.recordHeartbeat({ status: 'starting' });
    client.enablePostLaunchRecovery();
    const heartbeat = client.recordHeartbeat({ status: 'running' });
    await vi.waitFor(() => expect(heartbeatPending).toBe(true));
    const event = client.appendEvent({
      kind: 'event',
      lineage,
      schemaVersion: 1,
      sequence: 0,
      event: { type: 'worker.ready', data: {} },
    });
    try {
      await eventAttempted.promise;
      await reconnectEntered.promise;
      expect(maxActiveHeartbeats).toBe(1);
      expect(reconnectAttempts).toBe(0);
    } finally {
      release();
      await Promise.allSettled([heartbeat, event]);
    }
    await expect(heartbeat).resolves.toEqual(heartbeatAck);
    await expect(event).resolves.toMatchObject({ accepted: true });
    expect(acceptedSequences).toEqual([0, 1]);
    expect(reconnectAttempts).toBe(1);
    expect(maxActiveHeartbeats).toBe(1);
  });

  it('shares one reconnect heartbeat with a simultaneously blocked heartbeat', async () => {
    let reconnectAttempts = 0;
    let reconnected = false;
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async (url, init) => {
        const path = url;
        const body = JSON.parse(init.body) as Record<string, unknown>;
        if (path.endsWith('/heartbeat') && body.sequence === 0) {
          return { ok: true, status: 200, text: async () => JSON.stringify(heartbeatAck) };
        }
        if (path.endsWith('/heartbeat') && body.reconnectKey) {
          reconnectAttempts += 1;
          if (reconnectAttempts > 1) {
            return {
              ok: false,
              status: 409,
              text: async () => JSON.stringify({ code: 'worker_control_identity_conflict' }),
            };
          }
          reconnected = true;
          return { ok: true, status: 200, text: async () => JSON.stringify(heartbeatAck) };
        }
        if (!reconnected) {
          return {
            ok: false,
            status: 503,
            text: async () =>
              JSON.stringify({
                code: 'worker_control_reconnect_required',
                message: 'Reconnect before retrying.',
              }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify(path.endsWith('/artifacts') ? { accepted: true } : heartbeatAck),
        };
      },
      lineage,
      token: 'token_control_1',
    });
    await client.recordHeartbeat({ status: 'starting' });
    client.enablePostLaunchRecovery();

    await expect(
      Promise.all([
        client.recordHeartbeat({ status: 'running' }),
        client.recordArtifactNotice(notice),
      ])
    ).resolves.toEqual([heartbeatAck, { accepted: true }]);
    expect(reconnectAttempts).toBe(1);
  });

  it('aborts an in-flight request when the supervisor signal fires and removes its listener', async () => {
    const controller = new AbortController();
    const abortReason = new Error('supervisor cancelled in-flight request');
    let fetchSignal: AbortSignal | undefined;
    let notifyEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve;
    });
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async (_url, init) => {
        fetchSignal = init.signal;
        notifyEntered();
        return new Promise(() => undefined);
      },
      lineage,
      token: 'token_control_1',
    });

    const pending = client.recordArtifactNotice(notice, controller.signal);
    await entered;
    controller.abort(abortReason);

    await expect(pending).rejects.toBe(abortReason);
    expect(fetchSignal?.aborted).toBe(true);
    expect(fetchSignal?.reason).toBe(abortReason);
  });

  it('drops a queued heartbeat aborted before its turn without advancing sequence or poisoning the queue', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const waitFirstStarted = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const sequences: number[] = [];
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body) as { sequence: number };
        sequences.push(body.sequence);
        if (sequences.length === 1) {
          firstStarted();
          await firstGate;
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(heartbeatAck) };
      },
      lineage,
      token: 'token_control_1',
    });

    const first = client.recordHeartbeat({ status: 'starting' });
    await waitFirstStarted;

    const secondController = new AbortController();
    const abortReason = new Error('queued heartbeat cancelled');
    const second = client.recordHeartbeat({ status: 'running' }, secondController.signal);
    secondController.abort(abortReason);
    releaseFirst();

    await expect(first).resolves.toEqual(heartbeatAck);
    await expect(second).rejects.toBe(abortReason);
    await expect(client.recordHeartbeat({ status: 'completed' })).resolves.toEqual(heartbeatAck);
    expect(sequences).toEqual([0, 1]);
  });

  it.each([
    'readback accepted',
    'ordinary stale',
    'fresh proof refused',
    'fresh proof ACK lost',
  ] as const)('bounds exact-next adoption after a lost heartbeat ACK (%s)', async (outcome) => {
    const requests: Array<{ sequence?: number; keyed: boolean; operation: string }> = [];
    let noticeAttempts = 0;
    const reply = (status: number, body: unknown) => ({
      ok: status === 200,
      status,
      text: async () => JSON.stringify(body),
    });
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage,
      token: 'control-fixture',
      fetch: async (path, init) => {
        const { sequence, reconnectKey } = JSON.parse(init.body);
        const heartbeat = path.endsWith('/heartbeat');
        requests.push({
          ...(heartbeat ? { sequence } : {}),
          keyed: reconnectKey !== undefined,
          operation: heartbeat ? 'heartbeat' : 'artifact',
        });
        if (!heartbeat) {
          noticeAttempts += 1;
          return noticeAttempts === 1
            ? reply(503, { code: 'worker_control_reconnect_required' })
            : reply(200, { accepted: true });
        }
        if (sequence === 2 && reconnectKey === undefined) throw new TypeError('ACK lost.');
        if (sequence === 2)
          return reply(409, {
            code:
              outcome === 'ordinary stale'
                ? 'worker_control_sequence_stale'
                : 'worker_control_heartbeat_already_accepted',
          });
        if (sequence === 3 && outcome === 'fresh proof refused')
          return reply(503, { code: 'worker_control_reconnect_required' });
        if (sequence === 3 && outcome === 'fresh proof ACK lost')
          throw new TypeError('Fresh proof ACK lost.');
        return reply(200, heartbeatAck);
      },
    });
    const signal = new AbortController().signal;
    await client.recordHeartbeat({ status: 'starting' });
    client.enablePostLaunchRecovery();
    await expect(client[workerHeartbeatTick](signal, signal, () => {})).resolves.toBe(true);
    await expect(client[workerHeartbeatTick](signal, signal, () => {})).resolves.toBe(false);

    const blocked = client.recordArtifactNotice(notice);
    if (outcome === 'readback accepted') await expect(blocked).resolves.toEqual({ accepted: true });
    else {
      await expect(blocked).rejects.toMatchObject({
        code:
          outcome === 'ordinary stale'
            ? 'worker_control_sequence_stale'
            : 'worker_control_reconnect_confirmation_failed',
      });
    }

    expect(requests).toEqual([
      { sequence: 0, keyed: false, operation: 'heartbeat' },
      { sequence: 1, keyed: false, operation: 'heartbeat' },
      { sequence: 2, keyed: false, operation: 'heartbeat' },
      { keyed: false, operation: 'artifact' },
      { sequence: 2, keyed: true, operation: 'heartbeat' },
      ...(outcome === 'ordinary stale'
        ? []
        : [{ sequence: 3, keyed: true, operation: 'heartbeat' }]),
      ...(outcome === 'readback accepted' ? [{ keyed: false, operation: 'artifact' }] : []),
    ]);
  });

  it('stops retrying retryable failures after disablePostLaunchRecovery is called', async () => {
    const { fetch, requests } = createFetchFixture([
      {
        body: { code: 'worker_control_reconnect_required', message: 'Reconnect required.' },
        ok: false,
        status: 503,
      },
      { body: { accepted: true }, ok: true, status: 200 },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      fetch,
      lineage,
      token: 'token_control_1',
    });
    client.enablePostLaunchRecovery();
    client.disablePostLaunchRecovery();

    await expect(client.recordArtifactNotice(notice)).rejects.toMatchObject({
      code: 'worker_control_reconnect_required',
      status: 503,
    });
    expect(requests).toHaveLength(1);
  });

  it.each(['artifact', 'heartbeat'] as const)(
    'stops a queued %s retry when recovery is disabled during backoff',
    async (requestKind) => {
      const { fetch, requests } = createFetchFixture([
        { body: heartbeatAck },
        { body: { code: 'temporary_unavailable' }, ok: false, status: 503 },
        { body: heartbeatAck },
      ]);
      const client = new WorkerControlClient({
        baseUrl: '/worker-control',
        fetch,
        lineage,
        token: 'control-fixture',
      });
      await client.recordHeartbeat({ status: 'starting' });
      client.enablePostLaunchRecovery();

      const waiting = Promise.withResolvers<void>();
      const remainingMs = LifecycleDeadline.prototype.remainingMs;
      const clock = vi
        .spyOn(LifecycleDeadline.prototype, 'remainingMs')
        .mockImplementation(function (this: LifecycleDeadline, cap) {
          const remaining = remainingMs.call(this, cap);
          if (cap === LIFECYCLE_DEFAULTS.workerControlRetryMs) waiting.resolve();
          return remaining;
        });
      try {
        const request =
          requestKind === 'artifact'
            ? client.recordArtifactNotice(notice)
            : client.recordHeartbeat({ status: 'running' });
        const outcome = request.catch((error: unknown) => error);
        await waiting.promise;
        client.disablePostLaunchRecovery();

        const result = await outcome;
        expect(requests).toHaveLength(2);
        expect(result).toMatchObject({ code: 'temporary_unavailable', status: 503 });
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('stops artifact replay when recovery is disabled before reconnect acknowledgement', async () => {
    const probing = Promise.withResolvers<void>();
    const acknowledge = Promise.withResolvers<void>();
    const { fetch, requests } = createFetchFixture([
      { body: heartbeatAck },
      { body: { code: 'worker_control_reconnect_required' }, ok: false, status: 503 },
      { body: heartbeatAck },
      { body: heartbeatAck },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control',
      lineage,
      token: 'control-fixture',
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (requests.length === 3) {
          probing.resolve();
          await acknowledge.promise;
        }
        return response;
      },
    });
    await client.recordHeartbeat({ status: 'starting' });
    client.enablePostLaunchRecovery();

    const outcome = client.recordArtifactNotice(notice).catch((error: unknown) => error);
    await probing.promise;
    client.disablePostLaunchRecovery();
    acknowledge.resolve();

    const result = await outcome;
    expect(requests).toHaveLength(3);
    expect(result).toMatchObject({ code: 'worker_control_reconnect_required', status: 503 });
  });

  it.each(['serialized heartbeat', 'periodic drain', 'already-accepted reconnect'] as const)(
    'starts no reconnect heartbeat when recovery is disabled during the %s wait',
    async (wait) => {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const refused = Promise.withResolvers<void>();
      const sentAfterStop: string[] = [];
      let stopped = false;
      const reply = (status: number, body: unknown) => ({
        ok: status === 200,
        status,
        text: async () => JSON.stringify(body),
      });
      const client = new WorkerControlClient({
        baseUrl: '/worker-control',
        lineage,
        token: 'control-fixture',
        fetch: async (path, init) => {
          const { sequence, reconnectKey } = JSON.parse(init.body);
          const keyed = reconnectKey !== undefined;
          if (stopped) sentAfterStop.push(path);
          if (!path.endsWith('/heartbeat')) {
            refused.resolve();
            return reply(503, { code: 'worker_control_reconnect_required' });
          }
          // The held exchange enters the transport before the stop, so it may still finish.
          if (wait !== 'already-accepted reconnect' && sequence === 1 && !keyed) {
            entered.resolve();
            await release.promise;
            throw new TypeError('ACK lost.');
          }
          if (wait === 'already-accepted reconnect' && sequence === 2) {
            if (!keyed) throw new TypeError('ACK lost.');
            entered.resolve();
            await release.promise;
            return reply(409, { code: 'worker_control_heartbeat_already_accepted' });
          }
          return reply(200, heartbeatAck);
        },
      });
      const signal = new AbortController().signal;
      await client.recordHeartbeat({ status: 'starting' });
      client.enablePostLaunchRecovery();
      let held: Promise<unknown> = Promise.resolve();
      if (wait === 'already-accepted reconnect') {
        await client[workerHeartbeatTick](signal, signal, () => {});
        await client[workerHeartbeatTick](signal, signal, () => {});
      } else {
        held = (
          wait === 'serialized heartbeat'
            ? client.recordHeartbeat({ status: 'running' })
            : client[workerHeartbeatTick](signal, signal, () => {})
        ).catch(() => undefined);
        await entered.promise;
      }

      const outcome = client.recordArtifactNotice(notice).catch((error: unknown) => error);
      await refused.promise;
      if (wait === 'already-accepted reconnect') await entered.promise;
      // Let the refused artifact hand its reconnect to the wait under test.
      else await new Promise((resolve) => setImmediate(resolve));
      stopped = true;
      client.disablePostLaunchRecovery();
      release.resolve();
      await held;
      // The artifact settles only after its reconnect has settled, so every send it caused is counted.
      const result = await outcome;

      expect(sentAfterStop).toEqual([]);
      expect(result).toMatchObject({ code: 'worker_control_reconnect_required', status: 503 });
    }
  );

  it('normalizes non-JSON and code-less error responses into bounded WorkerControlError codes', async () => {
    const { fetch, requests } = createFetchFixture([
      { ok: false, status: 502, text: '<html>Bad Gateway</html>' },
      { body: { code: '   ', message: 'Upstream gateway error.' }, ok: false, status: 500 },
    ]);
    const client = new WorkerControlClient({
      baseUrl: '/worker-control///',
      fetch,
      lineage,
      token: 'token_control_1',
    });

    await expect(client.recordArtifactNotice(notice)).rejects.toEqual(
      expect.objectContaining({
        cause: undefined,
        code: 'worker_control_http_502',
        name: 'WorkerControlError',
        status: 502,
      })
    );
    await expect(client.recordArtifactNotice(notice)).rejects.toEqual(
      expect.objectContaining({
        cause: 'Upstream gateway error.',
        code: 'http_500',
        name: 'WorkerControlError',
        status: 500,
      })
    );
    expect(requests.map((request) => request.url)).toEqual([
      '/worker-control/artifacts',
      '/worker-control/artifacts',
    ]);
    expect(new WorkerControlError('custom_code', 400, null)).toBeInstanceOf(Error);
  });
});
