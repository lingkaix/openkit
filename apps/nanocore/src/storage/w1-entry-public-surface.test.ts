import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allocateEntityId } from '@openkit/protocol';
import ts from 'typescript6';
import { expect, it, onTestFinished, vi } from 'vitest';
import { prepareCommunicationOwner } from '../app.js';
import { createNanoHostTransportSessionAuthority } from '../auth/nanohost-transport-session.js';
import { openTestServerWork } from '../test-support/server-work-store.js';
import { communicationOwner } from './communication-owner.js';
import { getControlStoreWorkerClient } from './control-store-worker-client.js';
import { host, targetId } from './core-write-witness-host.fixture.js';
import { openUserDb, openWorkspaceDb } from './db.js';
import { transitionAdmittedNanoHostRuntimeTarget } from './nanohost-transport-owner.js';

type Methods<T> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof T];
// Only queries, handle factories, scalar-only calls and control capabilities.
// A newly exposed client method must acquire a probe or an explicit classification.
type NoWriteData =
  | 'closeServerOwner'
  | 'getOpeningRef'
  | 'revokeConnectionCommands'
  | 'reattachIsolatedHost'
  | 'readHostCensus'
  | 'runWorkerCloseout'
  | 'tryFreezeWorkspace'
  | 'tryFreezeWorkspaceAfterDrain'
  | 'ownsWorkspaceFreeze'
  | 'ownsWorkspaceRecoveryOrigin'
  | 'isWorkspaceRecoveryBinding'
  | 'enterWorkspaceMutation'
  | 'enterWorkspaceLatePublisher'
  | 'closeWorkspaceMutations'
  | 'reopenWorkspaceMutations'
  | 'restoreWorkspaceMutationsClosed'
  | 'isWorkspaceMutationClosed'
  | 'isWorkspaceCaptureActive'
  | 'isWorkspaceLifecycleClosed'
  | 'runWorkspaceDeletionExclusive'
  | 'setFileStorageAdmission'
  | 'getFileStorageAdmission'
  | 'waitForPublication'
  | 'assertExistingAppReadReady'
  | 'openExistingAppForRead'
  | 'captureReadBarrier'
  | 'finishCaptureReads'
  | 'readAdmittedNanoHost'
  | 'bindNanoHostOwner'
  | 'nanoHostEpochKernel'
  | 'communicationKernel'
  | 'serverWorkKernel'
  | 'bindServerWorkOwner'
  | 'reserveAppRollback'
  | 'checkpointWorkspaceForArchive'
  | 'drainWorkspacePreparations'
  | 'shutdown';

const input = Symbol('plain input');
const array = Symbol('array input');
const options = Symbol('options');

// All names are actual payload selectors, not extra properties on the receiver.
// An enumerable getter also catches spread, JSON and structuredClone of raw input.
const selectors = [
  'kind',
  'input',
  'operation',
  'workspaceId',
  'dataRoot',
  'scope',
  'requestId',
  'command',
  'database',
  'databaseKey',
  'targetId',
  'actor',
  'attempt',
  'attemptId',
  'id',
  'objectId',
  'spec',
  'incarnationId',
  'ref',
  'binding',
  'sandboxBindingRef',
  'sandboxIntegrationBindingRef',
  'lineage',
  'placement',
  'owner',
  'payload',
  'action',
  'originalKey',
  'expectedTenure',
  'mutation',
  'presentation',
  'status',
  'record',
  'signal',
  'lease',
  'session',
  'proof',
  'origin',
  'userId',
  'channelId',
  'logicalModelId',
  'bodies',
  'event',
  'role',
  'authority',
];

function trappedArgument(marker: symbol, getter: () => never) {
  const value = marker === array ? [] : {};
  const keys = marker === array ? ['0'] : marker === options ? ['signal', 'deadline'] : selectors;
  for (const key of keys) Object.defineProperty(value, key, { enumerable: true, get: getter });
  return value;
}

it('[A2ii] every public write inspects descriptors in the first frame without invoking a caller getter', async () => {
  const h = await host();
  const client = getControlStoreWorkerClient();
  const { core, storage, exchange } = h;
  const root = core.dataRoot;
  const db = `core:${core.sqlite.name}`;
  const ws = allocateEntityId('ws');
  const workspace = openWorkspaceDb(root, ws);
  const user = openUserDb(root, allocateEntityId('usr'));
  onTestFinished(() => {
    user.sqlite.close();
    workspace.sqlite.close();
  });
  const server = await openTestServerWork(core);
  const communication = client.communicationKernel(core);
  const provision = await client.provisionServerOwner(root, communicationOwner);
  expect(provision.state).toBe('ready');
  const bound = await prepareCommunicationOwner({
    coreDb: core,
    mode: 'local',
    kernel: communication,
  });
  if (bound.state !== 'ready') throw new Error(bound.reason);
  const { attention, communication: discord } = bound.value.owners;
  const dbInput = [db, input];
  const coreInput = [core, input];
  const noop = async () => {};
  const calls: [string, object, string, unknown[]][] = [];
  // Inventory the callable type, not the object's enumerable keys: this includes
  // prototype methods, bound fields and optional methods on the admitted owners.
  function add<T extends object, Other extends Methods<T> = never>(
    label: string,
    owner: T,
    methods: Record<Exclude<Methods<T>, Other>, unknown[]>,
    ..._readsOrControl: Other[]
  ) {
    for (const [name, args] of Object.entries<unknown[]>(methods))
      calls.push([label, owner, name, args]);
  }
  add<typeof client, NoWriteData>('client', client, {
    bindAdmittedNanoHostOwnerV2: [input],
    coreJournalClassified: dbInput,
    pumpNativeHandoffOutbox: [input],
    tryResumeWorkspaceRecovery: [root, ws, input, async () => []],
    transferWorkspaceDeletionRecovery: [root, ws, undefined, input],
    restoreWorkspaceRecoveryClosed: [root, ws, input],
    bindWorkspaceRecovery: [root, ws, undefined, input],
    runOperation: [noop, undefined, input],
    runTurnPublication: [input, [], input, noop],
    open: [input],
    openServerOwner: [root, input],
    provisionServerOwner: [root, input],
    migrateServerOwner: [root, input],
    bindCommunicationOwner: [input],
    repairKernelCommand: coreInput,
    bindWorkspaceLifecycleWrite: [db, ws, undefined, noop, input],
    write: [db, array],
    recoveryHistory: [db, ws, input],
    recoverySafety: dbInput,
    recoveryMoveOut: dbInput,
    pinWorkspaceCapture: [undefined, input],
    finishWorkspaceCapturePin: [input],
    recoveryCapture: dbInput,
    recoveryCleanup: dbInput,
    transition: dbInput,
    products: dbInput,
    appendItem: dbInput,
    appendEvent: dbInput,
    publication: dbInput,
    projectCleanup: dbInput,
    threadReadMembership: dbInput,
    runtimePolicyPublication: coreInput,
    vault: [core, 'user', input],
    nanoHostTransport: dbInput,
    betterAuth: dbInput,
    adminRecovery: dbInput,
    appKernel: dbInput,
    workerControlEvidence: dbInput,
    generativePresentation: dbInput,
    observation: dbInput,
    provenance: dbInput,
    pendingCommand: dbInput,
    retainOriginalNanoHostStop: [root, input],
    journal: dbInput,
    workspaceCapability: [workspace, input],
    localIdentity: coreInput,
    bootstrapConsume: coreInput,
    bootstrapEnsure: coreInput,
    accessTokenLifecycle: coreInput,
    securityTrigger: coreInput,
    serverAdminTokenDefault: coreInput,
    stageWorkspaceQueueInput: [root, input],
    standaloneAudit: coreInput,
    recordResolvedAgentSetup: [workspace, input],
    recordCommandReceipt: [root, input],
    scopedNotebookSql: dbInput,
    userCapability: [user, input],
    coreBootAudit: coreInput,
    coreCapability: coreInput,
    capability: dbInput,
    goal: dbInput,
    applyWorkspaceSchema: [input],
    material: dbInput,
    workerControlFinalStatus: dbInput,
    workerControlHeartbeat: dbInput,
    workerControlRecord: dbInput,
    coreJournal: dbInput,
    workerImage: dbInput,
    accessTokenVerification: dbInput,
    remoteMcpAudit: dbInput,
    runtimeTarget: dbInput,
    workspaceStageReview: dbInput,
    workspaceRecoveryDecision: dbInput,
    workspaceTakeover: dbInput,
    workspaceCapture: dbInput,
    privateWorkspace: dbInput,
    workspaceBaseline: dbInput,
    workspaceBackendHandoff: dbInput,
    workspaceReviewDecision: dbInput,
    workspaceReviewFinish: dbInput,
    automationScanner: dbInput,
    workspaceApplyPlan: dbInput,
    backendSession: dbInput,
    executionAttempt: dbInput,
    harnessLifecycle: dbInput,
    workerStorageBinding: dbInput,
    recoverySourceReactivation: dbInput,
    recoveryTargetPreparation: dbInput,
    recoveryTargetRegistration: dbInput,
    workspaceDeletion: dbInput,
    coreSharing: dbInput,
    evaluationCandidate: dbInput,
    review: dbInput,
    terminal: dbInput,
    checkpoint: [db, options],
    reclaim: [db, options],
    closeWorkspaceForRecovery: [input],
    closeWorkspaceArchiveChildren: [root, ws, undefined, noop, array],
    close: [db, undefined, undefined, options],
    sealRecovery: dbInput,
    tryPauseForWorkspaceCapture: [db, noop, options],
    pauseForDataRootBackup: [db, options],
  });
  const { owner, kernel, v2 } = storage;
  if (!v2) throw new Error('The admitted V2 writer is missing.');
  add('v2', v2, { submitTargetClose: [input] }, 'readNanoHostSnapshot');
  add('storage', storage, { enrollTransport: [input] });
  add(
    'transport',
    { transitionAdmittedNanoHostRuntimeTarget },
    { transitionAdmittedNanoHostRuntimeTarget: [storage, input] }
  );
  add(
    'owner',
    owner,
    {
      allocateTransportConnection: [kernel, input, h.connection],
      receiveEffectResult: [h.connection, createNanoHostTransportSessionAuthority(), input, noop],
      transport: [input],
      enrollTransport: [input],
      administerTransport: [input],
      admitRetirementInspection: [input],
      firstSubmission: [input],
      harnessLifecycle: [input],
      abandonTerminalScopes: [input],
      workerControlHeartbeat: [input],
      workerControlRecord: [input],
      workerControlFinalStatus: [input],
      workerImage: [input],
      settlePreparedImage: [input],
      backendSession: [input],
      recoverUndeliveredSuccessor: [input, 'close'],
      closeRecovery: [input],
      commitCleanupOnly: [input],
      classifyRecovery: [input],
      workerStorageBinding: [input],
      reserveStoragePurge: [input],
      writeStorageAttachment: [input],
      writeIdleHarnessDrain: [input],
      releaseIdleSandboxStorage: [input],
      transitionRuntimeTarget: [kernel, input],
      beginEpochRetirement: [input],
      stageEpochInvalidation: [input],
      settleEpochInvalidation: [input],
    },
    'readRuntimeTarget',
    'readIngressSealed',
    'releaseTerminalScopes',
    'prepareRuntimeTarget',
    'verifyCaptureAtGate',
    'read',
    'readPendingEpochRetirement',
    'listTransportTokens',
    'readEpochInvalidation'
  );
  add('harness', owner.harnessTurnLifecycle, {
    queue: [input],
    dispatch: [input],
    settle: [input],
    acknowledge: [input],
    disposeIdleMembers: [input],
    claimIdleCaptureDrain: [input],
  });
  add(
    'refusal',
    owner.releaseRefusal,
    { record: [input], handoff: [input, null] },
    'reconcile',
    'withCarriage'
  );
  add(
    'epoch',
    kernel,
    { reserveHolderIntent: [input], fenceNanoHostEpoch: [input] },
    'inspectNanoHostEpochFence'
  );
  add(
    'communication',
    communication,
    {
      reserveChannelInbound: [input],
      bindChannelInboundOrigin: [input],
      settleChannelInbound: [input],
      relayPairingAudit: [input],
    },
    'status',
    'inspectChannelInbound',
    'inspectPairingAudit'
  );
  add(
    'communication.attention',
    attention,
    { enqueue: [input], claim: [input], settle: [input] },
    'read',
    'reconcile',
    'withWorkspace'
  );
  add(
    'communication.owner',
    discord,
    { unbindCredential: [input], runRetention: [input] },
    'withBinding'
  );
  add(
    'communication.discord',
    discord.storage,
    {
      stageEnvelope: [input],
      revokeChallenges: [input],
      issueChallenge: [input, {}],
      pair: [input],
      unbind: [input],
      writeDisclosure: [input],
      decideInbound: [input, noop],
      settleInbound: [input],
      settleHandled: [input],
      settleRefusal: [input],
    },
    'status',
    'readBinding',
    'resolveBinding',
    'readDisclosure',
    'readInboundProof'
  );
  add(
    'serverWork',
    server.binding.kernel,
    { decideServerWork: [input] },
    'status',
    'inspectServerWork'
  );
  add(
    'serverWork.owner',
    server.binding.owner,
    {
      stage: [input],
      settle: [input],
      claimCallContact: [input],
      stageKnowledge: [input],
      writeRouteLineage: [input, {}],
      publishTurnProgress: [input, {}],
      appendObservation: [{}, input],
    },
    'status',
    'readUsageIds',
    'readIntent',
    'readLocalReceipt',
    'isPublished'
  );
  add(
    'nodeDriver',
    exchange.createNodeDriver(targetId),
    { upsertDesiredObject: [input] },
    'advanceDesiredWant',
    'readDesiredSet',
    'readObjectStatus',
    'waitForObjectStatus'
  );
  // UR01/06 cover the binary exchange itself. These are the object write bindings.
  add(
    'exchange',
    exchange,
    {
      upsertDesiredObject: [targetId, input],
      advanceDesiredWant: [targetId, 'target', 'absent', input],
      admitImageObject: [input],
      runImageObject: [input],
      recoverImageObject: [input],
      admitSandboxObject: [input],
      withdrawSandboxObject: [input],
      startSandboxObject: [input],
      closeSandboxBridge: [input],
      stopSandboxObject: [input],
      recoverSandboxObject: [input],
      admitStorageObject: [input],
      runStorageObject: [input],
      admitTransferObject: [input],
      runTransferObject: [input],
    },
    'exchange',
    'fetchBuildInput',
    'fetchTransferImportBytes',
    'receiveTransferExportBytes',
    'fetchTransferCollectChecks',
    'receiveTransferCollectCandidate',
    'registerStatusConsumer',
    'readDesiredObject',
    'readDesiredSet',
    'readHostCensus',
    'waitForObjectStatus',
    'waitForSessionReady',
    'readImageObjectStatus',
    'withdrawImageObject',
    'waitForImageObject',
    'readSandboxObjectStatus',
    'awaitSandboxBridgeOpen',
    'readStorageObjectStatus',
    'withdrawStorageObject',
    'readTransferObjectStatus',
    'withdrawTransferObject',
    'createNodeDriver'
  );
  const violations: string[] = [];
  for (const [label, receiver, name, template] of calls) {
    const method = Reflect.get(receiver, name);
    const path = `${label}.${name}`;
    expect(typeof method, path).toBe('function');
    let getters = 0;
    const getter = () => {
      getters++;
      throw new Error('Untrusted accessor ran');
    };
    const marker = template.find((arg) => typeof arg === 'symbol');
    if (typeof marker !== 'symbol') throw new Error(`Missing getter probe for ${path}`);
    const payload = trappedArgument(marker, getter);
    const args = template.map((arg) => (arg === marker ? payload : arg));
    // Count inspection only on this exact caller object and only on the initial
    // synchronous stack. An unrelated failure before validation is not a pass.
    const descriptors = vi.spyOn(Object, 'getOwnPropertyDescriptor');
    const reflect = vi.spyOn(Reflect, 'getOwnPropertyDescriptor');
    const bulk = vi.spyOn(Object, 'getOwnPropertyDescriptors');
    let inspected = false;
    let result: unknown;
    try {
      result = Reflect.apply(method, receiver, args);
    } catch {
      // Synchronous refusal is allowed, but cannot conceal an accessor invocation.
    } finally {
      inspected =
        bulk.mock.calls.some(([value]) => value === payload) ||
        [...descriptors.mock.calls, ...reflect.mock.calls].some(
          ([value, key]) => value === payload && Object.hasOwn(payload, key)
        );
      bulk.mockRestore();
      reflect.mockRestore();
      descriptors.mockRestore();
    }
    await Promise.resolve(result).catch(() => {});
    if (getters || !inspected)
      violations.push(`${path}: getters=${getters}, synchronous inspection=${inspected}`);
  }
  // Public surface: operation, publication, closeout. Reservation, closeout credit,
  // progressCopy, workspaceLease and the resource slot stay inside the client.
  const publicRunOperationParameters: Parameters<typeof client.runOperation>['length'] = 3;
  expect({ parameters: client.runOperation.length, violations }).toEqual({
    parameters: publicRunOperationParameters,
    violations: [],
  });
});

// SUP-W1-TESTS-A-1215. These are structural checks of W1 Main, not the separate
// Main read-I/O debt in the rest of the application or the worker's SQL port.
// This set is closed. The moved reader is not named here.
const workerOnly = new Set([
  'core-write-c2a-read-worker.ts',
  'core-write-readback-worker.ts',
  'core-write-receipts.ts',
  'core-write-worker-helpers.ts',
]);

// Same value reachability as scripts/check-core-write-recut.mjs: a live import
// or re-export is an edge, a type import is not. A module reached from a Worker
// root and not from Main is the Worker's.
const srcRoot = fileURLToPath(new URL('../', import.meta.url));
const mainRoot = 'index.ts';
const workerRoots = [
  'storage/control-store-worker.ts',
  'storage/core-write-c2a-read-worker.ts',
  'storage/workspace-backup-worker.ts',
  'storage/control-store-pending-plan-worker.ts',
];

function productionPath(path: string) {
  return !/(?:^|\/)(?:test-support|__tests__|__fixtures__|node_modules)(?:\/|$)|\.(?:test|spec|test-support|fixture|d)\.[cm]?[jt]sx?$/.test(
    path
  );
}

function* productionSources(dir: string): Generator<string> {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, item.name);
    const path = relative(srcRoot, file).split(sep).join('/');
    if (!productionPath(path)) continue;
    if (item.isDirectory()) yield* productionSources(file);
    else if (item.isFile() && /\.[cm]?[jt]sx?$/.test(path)) yield path;
  }
}

function runtimeNamed(bindings: ts.NamedImportBindings | ts.NamedExports | undefined) {
  if (!bindings || ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)) return true;
  return bindings.elements.length === 0 || bindings.elements.some((element) => !element.isTypeOnly);
}

function liveSpecifiers(source: ts.SourceFile) {
  const specs: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const live = !clause?.isTypeOnly && (!!clause?.name || runtimeNamed(clause?.namedBindings));
      if (live && ts.isStringLiteral(node.moduleSpecifier)) specs.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const live = !node.isTypeOnly && runtimeNamed(node.exportClause);
      if (live && ts.isStringLiteral(node.moduleSpecifier)) specs.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      !node.isTypeOnly &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      specs.push(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specs;
}

function modulePath(from: string, specifier: string, files: Set<string>) {
  if (!specifier.startsWith('.')) return specifier;
  const resolved = posix.join(posix.dirname(from), specifier);
  const base = resolved.replace(/\.[mc]?jsx?$/, '');
  return (
    [resolved, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.cts`, `${base}/index.ts`].find(
      (candidate) => files.has(candidate)
    ) ?? `${base}.ts`
  );
}

function reachable(edges: Map<string, string[]>, roots: readonly string[]) {
  const seen = new Set(roots);
  for (const path of seen) for (const next of edges.get(path) ?? []) seen.add(next);
  return seen;
}

let valueEdges: Map<string, string[]> | undefined;

function valueImportEdges() {
  if (valueEdges) return valueEdges;
  const files = new Set(productionSources(srcRoot));
  const edges = new Map<string, string[]>();
  for (const path of files) {
    const source = ts.createSourceFile(
      path,
      readFileSync(join(srcRoot, path), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const deps: string[] = [];
    for (const specifier of liveSpecifiers(source)) {
      const target = modulePath(path, specifier, files);
      if (files.has(target)) deps.push(target);
    }
    edges.set(path, deps);
  }
  valueEdges = edges;
  return edges;
}

function sourcePath(storageRelative: string) {
  return storageRelative.startsWith('../')
    ? storageRelative.slice('../'.length)
    : `storage/${storageRelative}`;
}

function isValueWorkerOnly(storageRelative: string) {
  const path = sourcePath(storageRelative);
  const edges = valueImportEdges();
  return reachable(edges, workerRoots).has(path) && !reachable(edges, [mainRoot]).has(path);
}

function mainSources() {
  const storage = new URL('./', import.meta.url);
  const modules = readdirSync(storage).filter(
    (file) =>
      /^(core-write-|control-store-worker-client|nanohost-transport-owner|nanohost-core-reads-factory|communication-(attention|discord)\.|server-owner-bindings|server-work-product-reads).*\.ts$/.test(
        file
      ) &&
      !/\.(test|fixture|d)\.ts$/.test(file) &&
      !workerOnly.has(file) &&
      !isValueWorkerOnly(file)
  );
  return [
    ...modules,
    '../runtime/nanohost-object-exchange.ts',
    '../auth/nanohost-transport-admission.ts',
  ].filter((file) => !isValueWorkerOnly(file));
}

function sqliteAuthority(path: string, text: string) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const hits = new Set<string>();
  function visit(node: ts.Node) {
    // Only the worker executes this transaction callback. The shared file also
    // declares Main ports, so do not exempt the entire file.
    if (
      path === 'core-write-ports.ts' &&
      ts.isInterfaceDeclaration(node) &&
      node.name.text === 'CoreWriteControlStoreDecisionPort'
    )
      return;
    const handle =
      (ts.isPropertyAccessExpression(node) && node.name.text === 'sqlite') ||
      (ts.isBindingElement(node) &&
        (node.propertyName ?? node.name).getText(source) === 'sqlite') ||
      (ts.isPropertySignature(node) && node.name.getText(source) === 'sqlite') ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression) &&
        node.argumentExpression.text === 'sqlite') ||
      (ts.isTypeReferenceNode(node) &&
        /^(?:Database(?:\.Database)?|ServerOwnerReadConnectionOpener)$/.test(
          node.typeName.getText(source)
        )) ||
      (ts.isImportDeclaration(node) &&
        !(path === 'core-write-ports.ts' && node.importClause?.isTypeOnly) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        ['better-sqlite3', 'node:sqlite'].includes(node.moduleSpecifier.text));
    const callback =
      ts.isParameter(node) &&
      ts.isIdentifier(node.name) &&
      /^(?:sqlite|openReadConnection)$/.test(node.name.text);
    if (handle || callback) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      hits.add(`${path}:${line + 1}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...hits];
}

it('[A2iii] W1 Main has no SQLite handle, injected opener or SQLite callback', () => {
  const reader = 'core-write-reads.ts';
  // The reader is a Worker by value reachability, not by an allow-list name.
  expect(workerOnly.has(reader)).toBe(false);
  expect(isValueWorkerOnly(reader)).toBe(true);
  const modules = mainSources();
  expect(modules).not.toContain(reader);
  expect(modules).toEqual(
    expect.arrayContaining([
      'control-store-worker-client.ts',
      'core-write-entry.ts',
      'nanohost-transport-owner.ts',
    ])
  );
  const readerHits = sqliteAuthority(
    reader,
    readFileSync(new URL(`./${reader}`, import.meta.url), 'utf8')
  );
  expect(readerHits.length).toBeGreaterThan(0);
  const withMainValueImport = new Map(
    [...valueImportEdges()].map(([path, deps]) => [path, [...deps]])
  );
  const mainDeps = withMainValueImport.get(mainRoot);
  if (!mainDeps) throw new Error('index.ts is not in the value-import graph');
  mainDeps.push(sourcePath(reader));
  const reached = sourcePath(reader);
  expect(
    reachable(withMainValueImport, workerRoots).has(reached) &&
      !reachable(withMainValueImport, [mainRoot]).has(reached)
  ).toBe(false);
  const hits = modules.flatMap((path) =>
    sqliteAuthority(path, readFileSync(new URL(path, import.meta.url), 'utf8'))
  );
  expect(hits).toEqual([]);
});
