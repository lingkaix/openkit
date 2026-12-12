import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { ControlStoreWorkerError } from './lifecycle-commit-p03.js';
import { nativeProductScope } from './workspace-file-records.js';

/** Publishes an admitted chat A4 decision through the original Workspace writer. */
export async function publishRetainedAgentStart(
  workspace: {
    getDataRoot(): string | null;
    enterWorkspaceMutation(workspaceId: string): () => void;
    assertWorkspacePublicationAcknowledged(workspaceId: string): void;
  },
  workspaceId: string,
  input: NonNullable<
    Parameters<ReturnType<typeof getControlStoreWorkerClient>['products']>[1]['agentStart']
  >,
  recheck: () => void | Promise<void>
): Promise<boolean> {
  const release = workspace.enterWorkspaceMutation(workspaceId);
  try {
    const dataRoot = workspace.getDataRoot();
    if (!dataRoot) throw new Error('Native product storage is not configured.');
    workspace.assertWorkspacePublicationAcknowledged(workspaceId);
    const scope = nativeProductScope(dataRoot, { kind: 'workspace', workspaceId });
    const client = getControlStoreWorkerClient();
    const database = `workspace:${scope.path}`;
    await client.open({
      database,
      path: scope.path,
      dataRoot,
      create: false,
      initialize: 'workspace',
      productOwner: scope.owner,
      contentMount: scope.contentMount,
    });
    await recheck();
    await client.products(database, { products: [], entries: [], agentStart: input });
    return true;
  } catch (error) {
    if (error instanceof ControlStoreWorkerError && error.code === 'precondition') return false;
    throw error;
  } finally {
    release();
  }
}
