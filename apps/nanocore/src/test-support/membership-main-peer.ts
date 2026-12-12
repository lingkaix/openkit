import { Hono } from 'hono';
import type { AuthVariables } from '../auth/middleware.js';
import { hasRegisteredWorkspaceMembershipReader } from '../auth/workspace-membership-context.js';
import { withWorkerWorkspaceMembership } from '../auth/workspace-membership-worker-read.js';
import { FsStore } from '../lib/store.js';
import { registerOperationJsonRoutes } from '../operation-json-routes.js';
import {
  getControlStoreWorkerClient,
  shutdownControlStoreWorkerClient,
} from '../storage/control-store-worker-client.js';
import { openCoreReadDb } from '../storage/db.js';
import { resolveWorkspaceMembershipRelation } from '../workspace-sharing.js';
import { operationRequest } from './operation-request.js';

export type MembershipMainRequest =
  | { kind: 'stop-worker' }
  | { kind: 'read'; workspaceId: string; userId: string; failRecheck?: true }
  | {
      kind: 'invitation';
      userId: string;
      operation: 'workspace.invitation-create' | 'workspace.my-invitation-accept';
      selectors: Record<string, unknown>;
      body: Record<string, unknown>;
    };

/** No fixture imports: this process must have the production Main reader setup. */
async function execute(dataRoot: string, request: MembershipMainRequest) {
  if (request.kind === 'stop-worker') {
    await shutdownControlStoreWorkerClient();
    return { stopped: true };
  }
  const registered = hasRegisteredWorkspaceMembershipReader();
  if (registered) throw new Error('The separate Main process registered a synchronous reader.');
  if (request.kind === 'invitation') {
    const core = openCoreReadDb(dataRoot);
    try {
      const store = new FsStore({ dataRoot });
      const app = new Hono<{ Variables: AuthVariables }>();
      app.use('*', async (context, next) => {
        context.set('actor', { kind: 'session', userId: request.userId });
        await next();
      });
      registerOperationJsonRoutes({
        app,
        coreDb: core,
        inflightCommands: new WeakMap(),
        requestStore: () => store,
      });
      const reply = await app.request(
        ...operationRequest(request.operation, request.selectors, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request.body),
        })
      );
      return { status: reply.status, body: await reply.json() };
    } finally {
      core.sqlite.close();
    }
  }
  const { workspaceId, userId } = request;
  const core = openCoreReadDb(dataRoot);
  const selector = { mode: 'workspace', workspaceId, memberUserIds: [userId] } as const;
  const readRole = () => resolveWorkspaceMembershipRelation(core, workspaceId, userId);
  const client = getControlStoreWorkerClient();
  const sharing = client.coreSharing.bind(client);
  const failure = new Error('Injected refusal of the exact Workspace membership query.');
  let failNext = false;
  let injected = false;
  let requests = 0;
  const generations: number[] = [];
  client.coreSharing = async (...args) => {
    if (args[1].command !== 'workspace.membership.query') return await sharing(...args);
    if (args[1].targetWorkspaceId !== workspaceId)
      throw new Error('Membership query selected a different Workspace.');
    requests += 1;
    if (failNext) {
      injected = true;
      throw failure;
    }
    const reply = await sharing(...args);
    if (reply.kind === 'membership-snapshots') {
      for (const snapshot of reply.value) generations.push(snapshot.generation);
    }
    return reply;
  };
  try {
    const result = await withWorkerWorkspaceMembership(core, selector, async () => {
      if (!request.failRecheck) return { role: readRole() };
      const priorRole = readRole();
      failNext = true;
      const rechecked = await withWorkerWorkspaceMembership(core, selector, readRole).catch(
        (error: unknown) => {
          if (error !== failure) throw error;
          return null;
        }
      );
      return { priorRole, rechecked, role: readRole() };
    });
    return { ...result, registered, generations, requests, injected, outsideRole: readRole() };
  } finally {
    client.coreSharing = sharing;
    core.sqlite.close();
  }
}

if (process.send && process.argv[2]) {
  const dataRoot = process.argv[2];
  process.on('message', (request: MembershipMainRequest) => {
    void execute(dataRoot, request).then(
      (result) => process.send?.({ result }),
      (error: unknown) =>
        process.send?.({ error: error instanceof Error ? error.stack : String(error) })
    );
  });
}
