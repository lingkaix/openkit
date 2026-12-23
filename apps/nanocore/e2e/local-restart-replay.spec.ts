import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchWhenCaptureAllows } from './_lib/capture-fence.js';
import {
  listedLocalWorkspaceId,
  type NanoCoreHarness,
  removeDataRoot,
  startNanoCoreHarness,
} from './_lib/harness.js';

let harness: NanoCoreHarness | null = null;
let dataRootToRemove: string | null = null;

afterEach(async () => {
  const current = harness;
  harness = null;

  if (current) {
    await current.stop();
  }

  if (dataRootToRemove) {
    await removeDataRoot(dataRootToRemove);
    dataRootToRemove = null;
  }
});

describe('nanocore e2e local restart replay', () => {
  it('restarts against the same data root and exposes durable thread state through app read models', async () => {
    harness = await startNanoCoreHarness();
    dataRootToRemove = harness.dataRoot;

    const workspaceId = await listedLocalWorkspaceId(harness.baseUrl);
    const requestId = randomUUID();
    const threadResponse = await fetchWhenCaptureAllows(
      `${harness.baseUrl}/api/app/operations/thread.create`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-openkit-request-id': requestId },
        body: JSON.stringify({ workspaceId, name: 'Restart replay e2e', requestId }),
      }
    );
    const thread = (await threadResponse.json()) as { id: string; name: string };

    expect(threadResponse.status).toBe(200);

    const dataRoot = harness.dataRoot;
    await harness.stop();
    harness = await startNanoCoreHarness({ dataRoot });

    const dashboardResponse = await fetchWhenCaptureAllows(
      `${harness.baseUrl}/api/app/operations/thread.dashboard`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId: workspaceId, threadId: thread.id }),
      }
    );
    const dashboard = (await dashboardResponse.json()) as {
      thread: { id: string; name: string };
      turns: unknown[];
      artifacts: unknown[];
    };

    expect(dashboardResponse.status).toBe(200);
    expect(dashboard).toMatchObject({
      thread: { id: thread.id, name: 'Restart replay e2e' },
      turns: [],
      artifacts: [],
    });
  });
});
