// Half A, SUP-W1-TESTS-A-1215. Each pair changes one authority decision.
// The recut checker appends these to its own green module graph in examples().
const client = 'storage/control-store-worker-client.ts';
const entry = 'storage/core-write-entry.ts';
const owner = 'storage/nanohost-transport-owner.ts';
const exchange = 'runtime/nanohost-object-exchange.ts';

export const w1EntrySamples = [
  [
    'A1a',
    'storage/control-store-worker.ts',
    'if (cursorAdvances) owner.hostSyncCursorByTarget.set(syncTargetId, nextCoords);',
    'if (!replayState.exactReplayMatched && cursorAdvances) owner.hostSyncCursorByTarget.set(syncTargetId, nextCoords);',
  ],
  [
    'A1b',
    entry,
    'function checkTenure() { if (!barrier.isOriginalConnectionCurrent(tenure)) return { outcomeClass: "refused", reason: "tenure_mismatch", provedNotCommitted: true }; }',
    'function checkTenure() { if (!barrier.isOriginalConnectionCurrent(tenure)) return { outcomeClass: "unknown", reason: "tenure_mismatch" }; }',
  ],
  [
    'A2i',
    client,
    'class ControlStoreWorkerClient { /** @internal */ public readonly entry = createCoreWriteEntry(deps); }',
    'class ControlStoreWorkerClient { readonly #entry = createCoreWriteEntry(deps); }',
  ],
  [
    'A2ii',
    client,
    'class ControlStoreWorkerClient { async write(database, input) { input = structuredClone(input); return submit(database, input); } }',
    'class ControlStoreWorkerClient { async write(database, input) { input = freezeEntry(input); return submit(database, input); } }',
  ],
  [
    'A2iii',
    owner,
    'interface Reader { read<T>(query: (sqlite: Database.Database) => T): T; }',
    'interface Reader { read(request: SnapshotRequest): Promise<SnapshotResult>; }',
  ],
  [
    'A2iv',
    client,
    'async function postWithNanoHostProof() { const resume = await client.pauseForDataRootBackup(workspaceKey); try { const end = await client.pauseForDataRootBackup(coreKey); try { await post(); } finally { end(); } } finally { resume(); } }',
    'async function postWithNanoHostProof() { const resume = await client.pauseForDataRootBackup([workspaceKey, coreKey]); try { await post(); } finally { resume(); } }',
  ],
  [
    'A2v',
    entry,
    "signal.addEventListener('abort', revoke, { once: true });",
    "import { addAbortListener } from 'node:events'; addAbortListener(signal, revoke);",
  ],
  [
    'A3',
    owner,
    'activeConnectionByTarget.delete(targetId);',
    "activeConnectionByTarget.set(targetId, { state: 'closed' });",
  ],
  [
    'A4',
    'auth/nanohost-transport-admission.ts',
    `const originalOccurrenceKey = \`close-disconnected:allocate:\${targetId}:\${uuid}\`;`,
    'const originalOccurrenceKey = formatCloseOccurrenceKey({ entry: "close-disconnected", targetId, uuid });',
  ],
  [
    'A5',
    exchange,
    'function onStatus() { emitSharedCommitNotice(root, targetId, objectId); }',
    'function onStatus() { return readDesiredObject(targetId, objectId); }',
  ],
  [
    'A6',
    client,
    'async function inspect(request) { return readWorkerClient.readSnapshot(request); }',
    'async function inspect(request) { return entry.submitRead(request); }',
  ],
  [
    'A7',
    entry,
    'const originalKey = callOptions?.originalKey ?? deriveOriginalKey(command);',
    'const originalKey = deriveOriginalKey(command); if (callOptions?.originalKey && !sameKey(originalKey, callOptions.originalKey)) throw invalidRequest();',
  ],
];
