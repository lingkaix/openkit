import { parentPort, workerData } from 'node:worker_threads';
import { createStorageOperationRegistry } from './storage/core-write-operation-table.js';
import { wireStorageWorker } from './storage/storage-worker.js';
import { channelsStorageBundles } from './storage-operations/channels.js';
import { entryStorageBundles } from './storage-operations/entry.js';
import { executionStorageBundles } from './storage-operations/execution.js';
import { filesStorageBundles } from './storage-operations/files.js';
import { gatewayStorageBundles } from './storage-operations/gateway.js';
import { historyStorageBundles } from './storage-operations/history.js';
import { hostsStorageBundles } from './storage-operations/hosts.js';
import { identityStorageBundles } from './storage-operations/identity.js';
import { knowledgeStorageBundles } from './storage-operations/knowledge.js';
import { lightAppsStorageBundles } from './storage-operations/light-apps.js';
import { policyStorageBundles } from './storage-operations/policy.js';
import { serverKnowledgeStorageOperations } from './storage-operations/server-knowledge.js';
import { supplyStorageBundles } from './storage-operations/supply.js';
import { vaultStorageBundles } from './storage-operations/vault.js';
import { workspaceStorageBundles } from './storage-operations/workspace.js';

/**
 * Single Entry-owned worker composition point (CLEAN-BASE-1222 one shape, Q-3).
 *
 * Assembles the bundle list of every owner (`storage-operations/<owner>.ts`, one declared port each)
 * into ONE sealed registry and binds it to the generic Database worker dispatcher (`wireStorageWorker`)
 * scoped to the canonical installation `dataRoot` supplied via `workerData`.
 * Database never imports domain modules; owners never register side effects on import.
 */
export const storageOperationRegistry = createStorageOperationRegistry([
  ...filesStorageBundles,
  ...identityStorageBundles,
  ...policyStorageBundles,
  ...historyStorageBundles,
  ...hostsStorageBundles,
  ...executionStorageBundles,
  ...workspaceStorageBundles,
  ...vaultStorageBundles,
  ...gatewayStorageBundles,
  ...channelsStorageBundles,
  ...supplyStorageBundles,
  ...knowledgeStorageBundles,
  serverKnowledgeStorageOperations,
  ...lightAppsStorageBundles,
  ...entryStorageBundles,
]);

const dataRoot =
  workerData !== null &&
  typeof workerData === 'object' &&
  typeof (workerData as { dataRoot?: unknown }).dataRoot === 'string'
    ? (workerData as { dataRoot: string }).dataRoot
    : undefined;

if (parentPort !== null) {
  wireStorageWorker(parentPort, storageOperationRegistry, { dataRoot });
}
