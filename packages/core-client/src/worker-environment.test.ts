import {
  workerEnvironmentActivationConfirmation,
  workerEnvironmentPurgeConfirmation,
} from '@openkit/app-api-schemas';
import { PROTOCOL_VERSION as CURRENT_PROTOCOL } from '@openkit/protocol';
import { describe, expect, it } from 'vitest';

import { createCoreClient as createClient } from './client.js';

const STORAGE_REF = 'wst_00000000-0000-7b39-9ec2-cb19893c9f63';
const DIGEST = `sha256:${'b'.repeat(64)}`;
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const TIMESTAMP = '2026-09-10T00:00:00.000Z';
const CONFIG_REVISION = `sha256:${'c'.repeat(64)}`;
const TARGET_GENERATION = `sha256:${'f'.repeat(64)}`;
const configuration = {
  expectedRevision: CONFIG_REVISION,
  targetGeneration: TARGET_GENERATION,
  dependencies: [
    {
      kind: 'agent-logical-model',
      target: 'coding',
      status: 'resolved' as const,
      revisionId: DIGEST,
      digest: CONFIG_REVISION,
    },
  ],
};
const environment = {
  attachmentGeneration: 1,
  contributors: [],
  createdAt: TIMESTAMP,
  layout: {
    family: 'openkit-worker',
    gid: 1000,
    platform: { architecture: 'arm64', os: 'linux' },
    targets: [{ target: '/workspace' }],
    uid: 1000,
    version: '1',
    workingDirectory: '/tmp/openkit-bootstrap',
  },
  layoutDigest: DIGEST,
  revision: 4,
  state: 'idle',
  storageRef: STORAGE_REF,
  updatedAt: TIMESTAMP,
  workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
};

describe('Worker environment App API client', () => {
  it('uses global Agent preparation, recovery, and activation routes', async () => {
    const requests: Array<{ body: Record<string, unknown>; path: string }> = [];
    const authoredCandidate = {
      artifactId: 'ar_00000000-0000-765f-9e4b-f410cda62de6',
      artifactVersion: 1 as const,
      contentDigest: DIGEST,
    };
    const resolvedCandidate = {
      artifactId: 'ar_00000000-0000-7fd1-9bc1-cf5509dbe80c',
      artifactVersion: 1 as const,
      contentDigest: DIGEST,
    };
    const replaceNow = {
      prompt: 'Continue the implementation with the prepared image.',
      threadId: 'th_00000000-0000-7f61-b900-3f424d23686a',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    };
    const target = { agentId: 'codex', kind: 'agent' as const };
    const affectedStorage = [{ expectedRevision: 4, storageRef: STORAGE_REF }];
    const client = createCoreClient({
      baseUrl: 'https://nanocore.test',
      fetch: async (request, init) => {
        const url = new URL(String(request));
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        requests.push({ body, path: url.pathname });
        if (url.pathname.endsWith('worker-environment.activate')) {
          return Response.json({
            affected: [{ ...affectedStorage[0], disposition: 'unknown' }],
            configuration: null,
            replaceNow,
            requestId: REQUEST_ID,
            resolvedCandidate,
            target,
          });
        }
        if (url.pathname.endsWith('worker-environment.prepare')) {
          return Response.json(
            {
              turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
              workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
            },
            { status: 202 }
          );
        }
        if (url.pathname.endsWith('turn.read')) {
          const result = {
            activationConfirmation: workerEnvironmentActivationConfirmation({
              image: {
                digest: DIGEST,
                environmentDefaults: {
                  defaultsDigest:
                    'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
                },
              },
              affectedStorage,
              configuration,
              replaceNow,
              resolvedCandidate,
              target,
            }),
            affectedStorage,
            authoredCandidate,
            configuration,
            image: {
              environmentDefaults: {
                defaultsDigest:
                  'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
                names: [],
                classification: 'unadmitted',
              },
              digest: DIGEST,
              platform: environment.layout.platform,
              storageLayout: {
                family: environment.layout.family,
                gid: environment.layout.gid,
                targets: environment.layout.targets,
                uid: environment.layout.uid,
                version: environment.layout.version,
                workingDirectory: environment.layout.workingDirectory,
              },
            },
            preparedAt: TIMESTAMP,
            replaceNow,
            requestId: REQUEST_ID,
            resolvedCandidate,
            target,
          };
          return Response.json({
            completedAt: TIMESTAMP,
            configVersion: null,
            contextPackageDigest: null,
            durationMs: null,
            error: null,
            id: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
            items: [],
            owner: { kind: 'workspace', workspaceId: 'ws_00000000-0000-7000-8000-000000000001' },
            preparation: { result, state: 'resolved' },
            startedAt: TIMESTAMP,
            status: 'completed',
            threadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
            triggerActor: { id: 'usr_00000000-0000-7000-8000-000000000001', kind: 'user' },
          });
        }
        return Response.json({
          activationConfirmation: workerEnvironmentActivationConfirmation({
            image: {
              digest: DIGEST,
              environmentDefaults: {
                defaultsDigest:
                  'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
              },
            },
            affectedStorage,
            configuration,
            replaceNow,
            resolvedCandidate,
            target,
          }),
          affectedStorage,
          authoredCandidate,
          configuration,
          image: {
            environmentDefaults: {
              defaultsDigest:
                'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
              names: [],
              classification: 'unadmitted',
            },
            digest: DIGEST,
            platform: environment.layout.platform,
            storageLayout: {
              family: environment.layout.family,
              gid: environment.layout.gid,
              targets: environment.layout.targets,
              uid: environment.layout.uid,
              version: environment.layout.version,
              workingDirectory: environment.layout.workingDirectory,
            },
          },
          preparedAt: TIMESTAMP,
          replaceNow,
          requestId: REQUEST_ID,
          resolvedCandidate,
          target,
        });
      },
    });

    await client.operations['worker-environment.prepare']({
      administrationThreadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
      configuration,
      declaration: { kind: 'reference', pullPolicy: 'never', ref: DIGEST },
      replaceNow,
      requestId: REQUEST_ID,
      target,
    });
    await client.operations['turn.read']({
      threadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    await client.operations['worker-environment.recover']({
      administrationThreadId: 'th_00000000-0000-7517-9a5a-1c5686fe112c',
      recoverFrom: authoredCandidate,
      requestId: '22222222-2222-4222-8222-222222222222',
    });
    await client.operations['worker-environment.activate']({
      affectedStorage,
      configuration,
      confirmation: workerEnvironmentActivationConfirmation({
        image: {
          digest: DIGEST,
          environmentDefaults: {
            defaultsDigest:
              'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a',
          },
        },
        affectedStorage,
        configuration,
        replaceNow,
        resolvedCandidate,
        target,
      }),
      replaceNow,
      requestId: REQUEST_ID,
      resolvedCandidate,
      target,
    });

    expect(requests.map(({ path }) => path)).toEqual([
      '/api/app/operations/worker-environment.prepare',
      '/api/app/operations/turn.read',
      '/api/app/operations/worker-environment.recover',
      '/api/app/operations/worker-environment.activate',
    ]);
    expect(requests[0]?.body).toMatchObject({ target, replaceNow });
    expect(requests[1]?.body).toEqual({
      threadId: 'th_00000000-0000-79b7-9009-e76cfeceddee',
      turnId: 'tu_00000000-0000-71df-9e29-90f5b5578e47',
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
    });
    expect(requests[2]?.body).toEqual({
      administrationThreadId: 'th_00000000-0000-7517-9a5a-1c5686fe112c',
      recoverFrom: authoredCandidate,
    });
  });

  it('uses logical list/status selectors, purge confirmation and request framing', async () => {
    const requests: Array<{ body: unknown; method: string; path: string }> = [];
    const client = createCoreClient({
      baseUrl: 'https://nanocore.test',
      fetch: async (request, init) => {
        const url = new URL(String(request));
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        requests.push({
          body,
          method: init?.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
        });
        if (url.pathname.endsWith('worker-environment.status')) {
          return Response.json({
            environment,
            storage: {
              attachment: null,
              capacity: { availableBytes: 512, totalBytes: 1024 },
              layoutDigest: DIGEST,
              scopeDigest: DIGEST,
              state: 'available',
              storageRef: STORAGE_REF,
              targets: [{ initialized: true, target: '/workspace', volumeRef: 'wsv_1' }],
            },
          });
        }
        if (url.pathname.endsWith('worker-environment.purge')) {
          return Response.json({
            environment: null,
            outcome: 'purged',
            requestId: REQUEST_ID,
            storageRef: STORAGE_REF,
          });
        }
        return Response.json({ items: [environment], nextCursor: null });
      },
    });

    await client.operations['worker-environment.list']({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ...{ limit: 12 },
    });
    await client.operations['worker-environment.status']({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      storageRef: STORAGE_REF,
    });
    await client.operations['worker-environment.purge']({
      workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
      ...{
        confirmation: workerEnvironmentPurgeConfirmation({
          expectedRevision: 4,
          storageRef: STORAGE_REF,
        }),
        expectedRevision: 4,
        requestId: REQUEST_ID,
        storageRef: STORAGE_REF,
      },
    });

    expect(requests).toEqual([
      {
        body: { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', limit: 12 },
        method: 'POST',
        path: '/api/app/operations/worker-environment.list',
      },
      {
        body: { workspaceId: 'ws_00000000-0000-7000-8000-000000000001', storageRef: STORAGE_REF },
        method: 'POST',
        path: '/api/app/operations/worker-environment.status',
      },
      {
        body: {
          workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
          confirmation: `purge-worker-environment:${STORAGE_REF}:4`,
          expectedRevision: 4,
          storageRef: STORAGE_REF,
        },
        method: 'POST',
        path: '/api/app/operations/worker-environment.purge',
      },
    ]);
  });

  it('rejects a purge whose confirmation and logical reference differ before transport', async () => {
    let calls = 0;
    const client = createCoreClient({
      baseUrl: 'https://nanocore.test',
      fetch: async () => {
        calls += 1;
        return Response.json({});
      },
    });
    const otherRef = 'wst_00000000-0000-7e5b-8ce2-9fffde100f4a';

    await expect(
      client.operations['worker-environment.purge']({
        workspaceId: 'ws_00000000-0000-7000-8000-000000000001',
        ...{
          confirmation: workerEnvironmentPurgeConfirmation({
            expectedRevision: 4,
            storageRef: otherRef,
          }),
          expectedRevision: 4,
          requestId: REQUEST_ID,
          storageRef: STORAGE_REF,
        },
      })
    ).rejects.toThrow(/Confirmation/);
    expect(calls).toBe(0);
  });
});

/** Supplies current metadata without consuming the command fixture response sequence. */
function createCoreClient(options: Parameters<typeof createClient>[0]) {
  const fetcher = options.fetch ?? globalThis.fetch;
  return createClient({
    ...options,
    fetch: (input, init) =>
      new URL(String(input)).pathname === '/api/meta'
        ? Promise.resolve(
            Response.json({
              protocolVersion: CURRENT_PROTOCOL,
              capabilities: [],
              eventFamilies: [],
            })
          )
        : fetcher(input, init),
  });
}
