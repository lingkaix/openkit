// openkit-test-platform: posix
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { hasRegisteredWorkspaceMembershipReader } from './auth/workspace-membership-context.js';
import { closeRetrievalServices } from './retrieval-service.js';
import { OPENKIT_WORK_MCP_ID } from './runtime/openkit-work-mcp.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from './storage/control-store-worker-client.js';
import { createMainThreadMcpFixture } from './test-support/worker-mcp-main-membership-fixture.js';

afterAll(async () => {
  await closeRetrievalServices();
  await shutdownControlStoreWorkerClient();
});

describe('worker-mcp-routes Main-thread Workspace membership loading', () => {
  it('loads Workspace membership through the Storage Worker for tools/list and tools/call work_artifact_submit without a Main synchronous reader', async () => {
    const fixture = await createMainThreadMcpFixture({ memberKind: 'admin' });
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const listServers = await fixture.mcpPost('_list-servers', {});
      expect(listServers.status).toBe(200);

      const listTools = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      expect(listTools.status).toBe(200);
      const listJson = (await listTools.json()) as {
        readonly result?: { readonly tools: ReadonlyArray<{ readonly name: string }> };
      };
      expect(listJson.result?.tools.some((tool) => tool.name === 'work_artifact_submit')).toBe(
        true
      );

      const callTool = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'work_artifact_submit',
          arguments: {
            requestId: randomUUID(),
            path: `${fixture.outputRoot}/golden-path.txt`,
            kind: 'file',
            title: 'golden-path.txt',
            mediaType: 'text/plain',
          },
        },
      });
      expect(callTool.status).toBe(200);
      const callJson = (await callTool.json()) as {
        readonly error?: { readonly code: number; readonly message: string };
        readonly result?: {
          readonly isError?: boolean;
          readonly structuredContent?: { readonly artifactId?: string };
        };
      };
      expect(callJson.error).toBeUndefined();
      expect(callJson.result?.isError).not.toBe(true);
      expect(callJson.result?.structuredContent?.artifactId).toMatch(/^ar_/);
      expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it('authorizes an active non-admin Workspace member on _list-servers, tools/list, and tools/call without a Main synchronous reader', async () => {
    const fixture = await createMainThreadMcpFixture({ memberKind: 'member' });
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const listServers = await fixture.mcpPost('_list-servers', {});
      expect(listServers.status).toBe(200);

      const listTools = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      });
      expect(listTools.status).toBe(200);
      const listJson = (await listTools.json()) as {
        readonly error?: unknown;
        readonly result?: { readonly tools: ReadonlyArray<{ readonly name: string }> };
      };
      expect(listJson.error).toBeUndefined();
      expect(listJson.result?.tools.some((tool) => tool.name === 'work_artifact_submit')).toBe(
        true
      );

      const callTool = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'work_artifact_submit',
          arguments: {
            requestId: randomUUID(),
            path: `${fixture.outputRoot}/member-output.txt`,
            kind: 'file',
            title: 'member-output.txt',
            mediaType: 'text/plain',
          },
        },
      });
      expect(callTool.status).toBe(200);
      const callJson = (await callTool.json()) as {
        readonly error?: unknown;
        readonly result?: {
          readonly isError?: boolean;
          readonly structuredContent?: { readonly artifactId?: string };
        };
      };
      expect(callJson.error).toBeUndefined();
      expect(callJson.result?.structuredContent?.artifactId).toMatch(/^ar_/);
      expect(fixture.captureArtifact).toHaveBeenCalledTimes(1);
    } finally {
      fixture.close();
    }
  });

  it('keeps unavailable Workspace membership as a fail-closed refusal on tools/call even for a deployment administrator', async () => {
    const fixture = await createMainThreadMcpFixture({ memberKind: 'admin' });
    const client = getControlStoreWorkerClient();
    const originalReadCore = client.readCoreSnapshotAtRoot.bind(client);
    const spy = vi.spyOn(client, 'readCoreSnapshotAtRoot').mockImplementation((async (
      dataRoot: string,
      queryName: Parameters<typeof client.readCoreSnapshotAtRoot>[1],
      params: Parameters<typeof client.readCoreSnapshotAtRoot>[2],
      timeoutMs?: number
    ) => {
      if (queryName === 'core.workspace-authority-read') {
        const reply = await originalReadCore(dataRoot, queryName, params, timeoutMs);
        if (reply.state === 'value') {
          return { ...reply, value: { snapshots: [] } };
        }
        return reply;
      }
      return await originalReadCore(dataRoot, queryName, params, timeoutMs);
    }) as typeof client.readCoreSnapshotAtRoot);
    try {
      expect(hasRegisteredWorkspaceMembershipReader()).toBe(false);

      const callTool = await fixture.mcpPost(OPENKIT_WORK_MCP_ID, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'work_artifact_submit',
          arguments: {
            requestId: randomUUID(),
            path: `${fixture.outputRoot}/denied.txt`,
            kind: 'file',
            title: 'denied.txt',
            mediaType: 'text/plain',
          },
        },
      });
      const callJson = (await callTool.json()) as {
        readonly error?: { readonly code: number; readonly message: string };
        readonly result?: { readonly structuredContent?: { readonly artifactId?: string } };
      };
      expect(callJson.result?.structuredContent?.artifactId).toBeUndefined();
      expect(callJson.error?.message).toContain(
        `Workspace membership authority is unavailable for ${fixture.workspaceId}.`
      );
      expect(fixture.captureArtifact).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      fixture.close();
    }
  });
});
