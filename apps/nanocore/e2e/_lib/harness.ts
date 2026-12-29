import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { onTestFailed } from 'vitest';
import { redactDiagnosticOutput } from '../../../../packages/worker-shim/src/turn.js';
import {
  type StandingConfigReadSet,
  selectReviewedWriteReadSet,
} from '../../src/test-support/core-process.js';
import { fetchWhenCaptureAllows } from './capture-fence.js';
import { cookieHeader, postJson as postJsonResponse } from './http.js';

/** Identifies the published SQLite file before a stopped-server fixture injects a fault. */
export function publishedWorkspaceDatabasePath(dataRoot: string, workspaceId: string): string {
  const directory = join(dataRoot, 'workspaces', workspaceId, 'db');
  const names = readdirSync(directory).filter(
    (name) => name.endsWith('.sqlite') && !name.endsWith('-wal') && !name.endsWith('-shm')
  );
  if (names.length !== 1) throw new Error('Fixture has no published Workspace database.');
  return join(directory, names[0]!);
}

export interface NanoCoreHarness {
  baseUrl: string;
  /** Positive process id recorded when this fixture spawned NanoCore. */
  corePid: number;
  dataRoot: string;
  /** True when this fixture asked to open public signup after the first administrator exists. */
  openRegistration: boolean;
  /** Marks the start of a child stderr window and returns its safe fingerprint reader. */
  startStderrFingerprint(): () => string;
  /** Immediately kills the child process and waits for exit. */
  kill(): Promise<void>;
  stop(): Promise<void>;
}

export interface NanoCoreHarnessOptions {
  coreMode?: 'local' | 'server';
  dataRoot?: string;
  /** Explicitly transfers runner-disconnect cleanup ownership of a caller-provided data root. */
  removeDataRootOnDisconnect?: boolean;
  env?: Record<string, string | undefined>;
  /** Fixed listener port reused across process restart. */
  port?: number;
  /** Enable public signup only on a fresh fixture that needs additional accounts. */
  openRegistration?: boolean;
  useSimulator?: boolean;
}

interface SseEventEnvelope {
  event: string;
  sequence: number;
  workspaceId: string;
  threadId: string;
  turnId: string;
  data: Record<string, unknown>;
}

const nanoCoreRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const defaultFailureEvidenceRoot = join(nanoCoreRoot, 'test-results', 'nanocore-e2e');

/** One fixture-owned NanoCore process whose harness may outlive runner control. */
interface ActiveHarnessProcess {
  /** Direct child recorded by the fixture's own spawn call; termination does not use its streams. */
  child: ChildProcess;
  /** Exact data root used by this fixture, including a restart reuse. */
  dataRoot: string;
  /** Directory incarnation owned at creation or explicit cleanup transfer, not just its path. */
  dataRootIdentity?: DataRootIdentity;
  /** Shared in-flight termination so concurrent cleanup does not duplicate ownership. */
  termination?: Promise<void>;
}

/** Filesystem identity retained across ordinary harness restarts. */
interface DataRootIdentity {
  dev: number;
  ino: number;
}

const activeHarnessProcesses = new Set<ActiveHarnessProcess>();
const harnessCreatedDataRoots = new Map<string, DataRootIdentity>();
let runnerDisconnectCleanupRegistered = false;

/** Tracks one positive-PID fixture child and arms runner-disconnect cleanup in forked workers. */
function trackHarnessProcess(active: ActiveHarnessProcess): void {
  activeHarnessProcesses.add(active);
  if (runnerDisconnectCleanupRegistered || !process.connected) return;
  runnerDisconnectCleanupRegistered = true;
  process.once('disconnect', cleanupHarnessesAfterRunnerDisconnect);
}

/** Stops one tracked child once and releases its registration after termination settles. */
function stopTrackedHarnessProcess(active: ActiveHarnessProcess): Promise<void> {
  active.termination ??= stopProcess(active.child).then(
    () => {
      activeHarnessProcesses.delete(active);
    },
    (error: unknown) => {
      active.termination = undefined;
      throw error;
    }
  );
  return active.termination;
}

/** Reaps every live harness fixture synchronously after the test runner relinquishes its worker. */
function cleanupHarnessesAfterRunnerDisconnect(): void {
  // A disconnecting worker can exit before promise continuations, so this final cleanup is
  // synchronous. Only roots created here or explicitly handed over are disposable fixture state.
  const failures: string[] = [];
  for (const entry of [...activeHarnessProcesses]) {
    activeHarnessProcesses.delete(entry);
    if (entry.child.exitCode === null && entry.child.signalCode === null) {
      try {
        const delivered = entry.child.kill('SIGKILL');
        if (!delivered && entry.child.exitCode === null && entry.child.signalCode === null) {
          failures.push(`could not deliver SIGKILL to positive child PID ${entry.child.pid}`);
        }
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (entry.dataRootIdentity) {
      try {
        removeOwnedDataRoot(entry.dataRoot, entry.dataRootIdentity);
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
  }
  if (failures.length === 0) return;
  for (const message of failures) {
    try {
      process.stderr.write(`NanoCore e2e runner-disconnect cleanup failed: ${message}\n`);
    } catch {
      // The disconnected runner may already have closed this reporting channel.
    }
  }
  process.exitCode = 1;
}

const stderrFrameNames = new Map<string, string>();
for (const file of [
  'runtime/goal-owner',
  'runtime/goal-coordinator',
  'runtime/idempotent-command',
  'storage/control-store-worker-client',
  'operation-json-routes',
]) {
  for (const [directory, extension] of [
    ['src', 'ts'],
    ['dist', 'js'],
  ]) {
    const path = join(nanoCoreRoot, directory, `${file}.${extension}`);
    const name = basename(path);
    stderrFrameNames.set(path, name);
    stderrFrameNames.set(pathToFileURL(path).href, name);
  }
}

/**
 * Starts a built NanoCore process for black-box e2e tests.
 */
export async function startNanoCoreHarness(
  options: NanoCoreHarnessOptions = {}
): Promise<NanoCoreHarness> {
  const port = options.port ?? (await findOpenPort());
  const createdDataRoot = options.dataRoot === undefined;
  const dataRoot = options.dataRoot ?? (await mkdtemp(join(tmpdir(), 'openkit-nanocore-e2e-')));
  if (createdDataRoot) {
    const identity = readDataRootIdentity(dataRoot);
    if (!identity) throw new Error('Harness-created data root is not a directory.');
    harnessCreatedDataRoots.set(dataRoot, identity);
  }
  const dataRootIdentity =
    options.removeDataRootOnDisconnect === true
      ? readDataRootIdentity(dataRoot)
      : harnessCreatedDataRoots.get(dataRoot);
  const coreMode = options.coreMode ?? 'local';
  const env: NodeJS.ProcessEnv = {
    ...processEnv(),
    ...(coreMode === 'server'
      ? { BETTER_AUTH_SECRET: 'openkit-nanocore-e2e-server-secret-at-least-32-characters' }
      : {}),
    ...options.env,
    OPENKIT_BIND_HOST: '127.0.0.1',
    OPENKIT_CORE_MODE: coreMode,
    OPENKIT_DATA_ROOT: dataRoot,
    PORT: String(port),
  };

  if (options.openRegistration && !createdDataRoot) {
    throw new Error('Signup fixtures require a new Data Root.');
  }
  if (options.useSimulator ?? true) {
    env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR = '1';
  } else {
    delete env.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR;
  }

  const configuredRetrievalKernel = env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE?.trim();
  if (configuredRetrievalKernel) {
    env.OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE = resolve(configuredRetrievalKernel);
  }

  const child = spawn(process.execPath, [join(nanoCoreRoot, 'dist', 'index.js')], {
    cwd: nanoCoreRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = captureProcessOutput(child);
  const baseUrl = `http://127.0.0.1:${port}`;

  if (child.pid === undefined || child.pid <= 0) {
    if (!options.dataRoot) await removeDataRoot(dataRoot);
    throw new Error('NanoCore harness could not record a positive child process id.');
  }
  const active: ActiveHarnessProcess = {
    child,
    dataRoot,
    dataRootIdentity,
  };
  trackHarnessProcess(active);
  registerFailureEvidence(child, output, sensitiveEnvironmentValues(env));

  try {
    await waitForHealth(baseUrl, child, output);
  } catch (error) {
    const portWasTaken = output
      .stderr()
      .includes(`EADDRINUSE: address already in use 127.0.0.1:${port}`);
    // Failed-start tests retain caller-owned evidence but must never leak a writer.
    activeHarnessProcesses.delete(active);
    try {
      await killProcess(child);
    } finally {
      if (!options.dataRoot) await removeDataRoot(dataRoot);
      activeHarnessProcesses.delete(active);
    }
    if (portWasTaken && options.port === undefined) return startNanoCoreHarness(options);
    throw error;
  }

  return {
    baseUrl,
    corePid: child.pid,
    dataRoot,
    openRegistration: options.openRegistration === true,
    startStderrFingerprint: output.startStderrFingerprint,
    kill: async () => {
      await killProcess(child);
      activeHarnessProcesses.delete(active);
    },
    stop: () => stopTrackedHarnessProcess(active),
  };
}

/** The Workspace that a running local Core admits for its owner. */
export async function listedLocalWorkspaceId(baseUrl: string): Promise<string> {
  const listed = await postJson(`${baseUrl}/api/app/operations/workspace.list`, {});
  const items = listed.items as Array<{ workspace?: { id?: string } }> | undefined;
  const workspaceId = items?.[0]?.workspace?.id;
  if (!workspaceId) throw new Error('The running Core admitted no Workspace.');
  return workspaceId;
}

/** Completes first-admin setup through the public API using this disposable root's operator emission. */
export async function completeServerBootstrap(
  harness: NanoCoreHarness,
  credential: 'bearer' | 'session-cookie' = 'bearer'
): Promise<string> {
  const owner = await bootstrapServerOwner(harness);
  return credential === 'session-cookie' ? owner.signIn() : owner.token;
}

/** Keep the bootstrap credential and the owner's Web sign-in distinct for mixed workflows. */
export async function bootstrapServerOwner(harness: NanoCoreHarness) {
  const owner = {
    email: 'bootstrap-owner@example.invalid',
    name: 'Bootstrap Owner',
    password: 'password123456',
  };
  const signup = await fetch(`${harness.baseUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(owner),
  });
  await signup.body?.cancel();
  if (signup.status !== 403) {
    throw new Error(`Pre-bootstrap signup must refuse; received ${signup.status}.`);
  }
  const emission = await readFile(
    join(harness.dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const token = /^Token: (\S+)$/m.exec(emission)?.[1];
  if (!token) throw new Error('Disposable server bootstrap emission is unavailable.');
  const response = await fetch(`${harness.baseUrl}/api/app/operations/bootstrap.consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      displayName: owner.name,
      email: owner.email,
      ownerUserId: 'usr_00000000-0000-7011-88df-c2b1e8466b6f',
      password: owner.password,
      token,
      tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  });
  if (response.status !== 201) {
    throw new Error(`Public server bootstrap must succeed; received ${response.status}.`);
  }
  const body: unknown = await response.json();
  if (!body || typeof body !== 'object' || !('token' in body) || typeof body.token !== 'string')
    throw new Error('Public server bootstrap did not return administrator access.');
  if (
    !('record' in body) ||
    !body.record ||
    typeof body.record !== 'object' ||
    !('tokenId' in body.record) ||
    typeof body.record.tokenId !== 'string'
  )
    throw new Error('The administrator credential has no public identity.');
  const signIn = async () => {
    const signedIn = await postJsonResponse(`${harness.baseUrl}/api/auth/sign-in/email`, {
      email: owner.email,
      password: owner.password,
    });
    if (!signedIn.ok) throw new Error('Bootstrap owner sign-in failed.');
    await signedIn.body?.cancel();
    return cookieHeader(signedIn);
  };
  if (harness.openRegistration) {
    await enablePublicSignup(harness, body.token);
  }
  return { token: body.token, tokenId: body.record.tokenId, signIn };
}

/** Public standing configuration key used with `config.read` and `config.apply`. */
export interface StandingConfigKey {
  readonly scopeKind: 'server' | 'workspace' | 'user';
  readonly ownerId: string;
  readonly kind: string;
  readonly instanceId: string;
}

/** Public standing configuration head returned by `config.read`. */
export interface StandingConfigHead {
  readonly targetGeneration: string;
  readonly currentRevisionId: string | null;
  readonly document: Record<string, unknown> | null;
  readonly readSet?: StandingConfigReadSet;
}

const SERVER_RUNTIME_KEY: StandingConfigKey = {
  scopeKind: 'server',
  ownerId: 'server',
  kind: 'server.runtime',
  instanceId: 'default',
};

/** Builds one Server-scoped standing configuration key. */
export function serverConfigKey(kind: string, instanceId = 'default'): StandingConfigKey {
  return { scopeKind: 'server', ownerId: 'server', kind, instanceId };
}

/** Writes `config/boot.jsonc` on a stopped root. Boot is the only file Core reads before SQLite. */
export async function writeBootConfig(
  dataRoot: string,
  document: Readonly<Record<string, unknown>>
): Promise<void> {
  await mkdir(join(dataRoot, 'config'), { recursive: true });
  await writeFile(join(dataRoot, 'config', 'boot.jsonc'), `${JSON.stringify(document)}\n`);
}

/** Posts one public operation and returns the JSON body, waiting out a startup capture fence. */
export async function postHarnessOperation(
  harness: Pick<NanoCoreHarness, 'baseUrl'>,
  operation: string,
  body: Record<string, unknown>,
  authorization?: string
): Promise<unknown> {
  const requestId = typeof body.requestId === 'string' ? body.requestId : undefined;
  const response = await fetchWhenCaptureAllows(
    `${harness.baseUrl}/api/app/operations/${operation}`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(requestId ? { 'x-openkit-request-id': requestId } : {}),
        ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
      },
      body: JSON.stringify(body),
    }
  );
  const payload: unknown = await response.json();
  if (!response.ok) {
    throw new Error(`${operation} returned ${response.status}: ${JSON.stringify(payload)}`);
  }
  return payload;
}

/** Reads one standing configuration head through public `config.read`. */
export async function readStandingConfig(
  harness: Pick<NanoCoreHarness, 'baseUrl'>,
  key: StandingConfigKey,
  authorization?: string
): Promise<StandingConfigHead> {
  const current = (await postHarnessOperation(
    harness,
    'config.read',
    { key },
    authorization
  )) as StandingConfigHead;
  if (typeof current.targetGeneration !== 'string' || current.targetGeneration.length === 0) {
    throw new Error(
      `Expected targetGeneration from config.read for ${key.scopeKind}/${key.kind}/${key.instanceId}.`
    );
  }
  return current;
}

/** Publishes one standing configuration document through public `config.apply`, validating reviewed readSets via the shared helper. */
export async function applyStandingConfig(
  harness: Pick<NanoCoreHarness, 'baseUrl'>,
  key: StandingConfigKey,
  document: Readonly<Record<string, unknown>> | null,
  prior: Pick<StandingConfigHead, 'targetGeneration' | 'currentRevisionId'> & {
    readonly readSet?: StandingConfigReadSet;
  },
  reason: string,
  authorization?: string,
  remove = false
): Promise<StandingConfigHead> {
  const text = document === null ? null : JSON.stringify(document);
  let expectedReadSet = remove ? undefined : prior.readSet;
  if (!remove && text !== null && prior.readSet) {
    const validateResponse = await fetchWhenCaptureAllows(
      `${harness.baseUrl}/api/app/operations/config.validate`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization: `Bearer ${authorization}` } : {}),
        },
        body: JSON.stringify({
          key,
          expectedRevisionId: prior.currentRevisionId,
          text,
          remove: false,
        }),
      }
    );
    if (validateResponse.ok) {
      const checked = (await validateResponse.json()) as {
        readonly currentReadSet?: StandingConfigReadSet;
        readonly readSet?: StandingConfigReadSet;
      };
      expectedReadSet = selectReviewedWriteReadSet(prior.readSet, checked);
    }
  }
  const requestId = randomUUID();
  await postHarnessOperation(
    harness,
    'config.apply',
    {
      requestId,
      key,
      targetGeneration: prior.targetGeneration,
      expectedRevisionId: prior.currentRevisionId,
      ...(expectedReadSet ? { expectedReadSet } : {}),
      text,
      remove,
      reason,
    },
    authorization
  );
  return await readStandingConfig(harness, key, authorization);
}

/** Opens public signup on `server.runtime` after the first administrator exists. */
async function enablePublicSignup(harness: NanoCoreHarness, authorization: string): Promise<void> {
  const current = await readStandingConfig(harness, SERVER_RUNTIME_KEY, authorization);
  const document = current.document ?? { schemaVersion: 1 };
  const auth =
    document.auth && typeof document.auth === 'object' && document.auth !== null
      ? (document.auth as Record<string, unknown>)
      : {};
  await applyStandingConfig(
    harness,
    SERVER_RUNTIME_KEY,
    {
      ...document,
      schemaVersion: 1,
      auth: { ...auth, signup: { enabled: true } },
    },
    current,
    'Enable public signup for the e2e fixture.',
    authorization
  );
}

/** Reads a directory incarnation without following a caller's replacement symlink. */
function readDataRootIdentity(dataRoot: string): DataRootIdentity | undefined {
  try {
    const stat = lstatSync(dataRoot);
    return stat.isDirectory() ? { dev: stat.dev, ino: stat.ino } : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Removes an owned directory only while its path still names the recorded incarnation. */
function removeOwnedDataRoot(dataRoot: string, identity: DataRootIdentity): void {
  const current = readDataRootIdentity(dataRoot);
  if (current?.dev !== identity.dev || current.ino !== identity.ino) return;
  rmSync(dataRoot, { force: true, recursive: true });
  harnessCreatedDataRoots.delete(dataRoot);
}

/** Removes an explicitly supplied temporary root, but never a replacement of a harness-owned root. */
export async function removeDataRoot(dataRoot: string): Promise<void> {
  const identity = harnessCreatedDataRoots.get(dataRoot) ?? readDataRootIdentity(dataRoot);
  if (identity) removeOwnedDataRoot(dataRoot, identity);
}

/**
 * Gives the configured default logical model live Gateway supply through a credential-free local Provider.
 *
 * Diagnostics publish `ready` only after setup supply accepts an Agent, and the
 * shipped routes need Provider credentials that a disposable root lacks.
 * Takes effect on the running Core through public configuration operations.
 */
export async function seedLocalSmartSupply(harness: NanoCoreHarness): Promise<void> {
  const providerKey = serverConfigKey('provider', 'provider_e2e');
  const providerPrior = await readStandingConfig(harness, providerKey);
  await applyStandingConfig(
    harness,
    providerKey,
    {
      schemaVersion: 2,
      id: 'provider_e2e',
      displayName: 'E2E Provider',
      kind: 'local',
      baseUrl: 'https://provider.example.com/v1',
      models: ['model-e2e'],
      defaultModel: 'model-e2e',
      // The synthetic uncatalogued model still obeys boot's known-context contract.
      modelMetadata: { 'model-e2e': { limit: { context: 16_000 } } },
      credentialSource: { kind: 'none' },
    },
    providerPrior,
    'Publish the e2e local Provider.'
  );
  const gatewayKey = serverConfigKey('gateway');
  const gatewayPrior = await readStandingConfig(harness, gatewayKey);
  if (!gatewayPrior.document) {
    throw new Error('Expected selected Server gateway configuration before e2e routing.');
  }
  const gateway = gatewayPrior.document as {
    defaultLogicalModelId?: string;
    logicalModels: Array<{ id: string }>;
  };
  const targetId = gateway.defaultLogicalModelId ?? 'core';
  await applyStandingConfig(
    harness,
    gatewayKey,
    {
      ...gateway,
      logicalModels: gateway.logicalModels.map((logicalModel) =>
        logicalModel.id === targetId
          ? {
              ...logicalModel,
              contextManagement: [{ type: 'compaction', compactThreshold: 12_000 }],
              routes: [
                {
                  id: `${targetId}-e2e`,
                  providerProfileId: 'provider_e2e',
                  providerModel: 'model-e2e',
                },
              ],
            }
          : logicalModel
      ),
    },
    gatewayPrior,
    'Route the default logical model to the e2e Provider.'
  );
}

/**
 * Reads SSE turn events until the supplied predicate is true.
 */
export async function readTurnEventsUntil(
  baseUrl: string,
  workspaceId: string,
  threadId: string,
  turnId: string,
  predicate: (event: SseEventEnvelope, events: SseEventEnvelope[]) => boolean,
  timeoutMs = 15_000
): Promise<SseEventEnvelope[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const events: SseEventEnvelope[] = [];

  try {
    const response = await fetch(
      `${baseUrl}/api/workspaces/${workspaceId}/threads/${threadId}/events?turnId=${turnId}&since=0`,
      { signal: controller.signal }
    );

    if (!response.ok || !response.body) {
      throw new Error(`SSE request failed with ${response.status}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();

      if (done) {
        return events;
      }

      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split('\n\n');
      buffer = chunks.pop() ?? '';

      for (const chunk of chunks) {
        const dataLine = chunk.split('\n').find((line) => line.startsWith('data: '));

        if (!dataLine) {
          continue;
        }

        const event = JSON.parse(dataLine.slice('data: '.length)) as SseEventEnvelope;
        events.push(event);

        if (predicate(event, events)) {
          await reader.cancel();
          return events;
        }
      }
    }
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Starts one turn through the public HTTP API.
 */
export async function startTurn(
  baseUrl: string,
  workspaceId: string,
  threadId: string,
  input: string
): Promise<Record<string, unknown>> {
  return postJson(`${baseUrl}/api/app/operations/turn.start`, {
    workspaceId,
    threadId,
    input,
    requestId: randomUUID(),
  });
}

/**
 * Returns process environment variables in a mockable wrapper.
 */
function processEnv(): NodeJS.ProcessEnv {
  return process.env;
}

/**
 * Posts a JSON body and returns a JSON object response.
 */
async function postJson(
  url: string,
  body: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(typeof body.requestId === 'string' ? { 'x-openkit-request-id': body.requestId } : {}),
    },
    body: JSON.stringify(
      url.includes('/api/app/operations/')
        ? Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'requestId'))
        : body
    ),
  });

  if (!response.ok) {
    throw new Error(`POST ${url} failed with ${response.status}: ${await response.text()}`);
  }

  return (await response.json()) as Record<string, unknown>;
}

/** Child process whose stdout and stderr pipes are present for bounded capture. */
type ChildProcessWithOutputStreams = ChildProcess & {
  stdout: Readable;
  stderr: Readable;
};

interface CapturedProcessOutput {
  stderr(): string;
  stdout(): string;
  startStderrFingerprint(): () => string;
}

/** Returns up to three distinct allowlisted V8 source locations without log text. */
function stderrFingerprint(window: string): string {
  const frames = new Set<string>();
  for (const line of window.split('\n')) {
    const frame = /^\s*at (?:async )?(?:.* \()?([^()]+):([1-9]\d{0,5}):\d+\)?\s*$/.exec(line);
    if (!frame) continue;
    const name = stderrFrameNames.get(frame[1]!);
    if (!name) continue;
    frames.add(`${name}:${frame[2]}`);
    if (frames.size === 3) break;
  }
  return frames.size === 0 ? 'unavailable' : [...frames].join(', ');
}

/**
 * Captures bounded child output for startup and request diagnostics.
 */
function captureProcessOutput(process: ChildProcessWithOutputStreams): CapturedProcessOutput {
  const stdout: string[] = [];
  const stderr: string[] = [];
  let stderrEnd = 0;
  const append = (buffer: string[], chunk: string) => {
    buffer.push(chunk);
    while (buffer.join('').length > 4000) {
      buffer.shift();
    }
  };

  process.stdout.on('data', (chunk: Buffer) => append(stdout, chunk.toString('utf8')));
  process.stderr.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    stderrEnd += text.length;
    append(stderr, text);
  });

  return {
    stderr: () => stderr.join(''),
    stdout: () => stdout.join(''),
    startStderrFingerprint: () => {
      const start = stderrEnd;
      return () => {
        const retained = stderr.join('');
        // The cursor stays valid when the bounded buffer drops older chunks.
        return stderrFingerprint(
          retained.slice(Math.max(0, retained.length - (stderrEnd - start)))
        );
      };
    },
  };
}

/** Writes one harness run's bounded server diagnostics after its owning test fails. */
function registerFailureEvidence(
  child: ChildProcess,
  output: CapturedProcessOutput,
  secrets: readonly string[]
): void {
  onTestFailed(async ({ task }) => {
    const evidenceRoot =
      process.env.OPENKIT_NANOCORE_E2E_EVIDENCE_ROOT ?? defaultFailureEvidenceRoot;
    const testName = redactDiagnosticOutput(task.name, secrets);
    const directory = join(evidenceRoot, `${evidenceSlug(testName)}-${randomUUID()}`);
    await mkdir(directory, { recursive: true });
    const summary = {
      testName,
      corePid: child.pid,
      exitCode: child.exitCode,
      signalCode: child.signalCode,
    };
    await Promise.all([
      writeFile(
        join(directory, 'stdout.log'),
        redactDiagnosticOutput(output.stdout(), secrets),
        'utf8'
      ),
      writeFile(
        join(directory, 'stderr.log'),
        redactDiagnosticOutput(output.stderr(), secrets),
        'utf8'
      ),
      writeFile(join(directory, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, 'utf8'),
    ]);
  });
}

/** Returns exact environment values whose keys normally carry credentials. */
function sensitiveEnvironmentValues(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(env).flatMap(([name, value]) =>
    value !== undefined &&
    /(?:secret|token|password|credential|key|cookie|session|auth[-_]?json)/iu.test(name)
      ? [value]
      : []
  );
}

/** Returns a bounded path-safe representation of a test name. */
function evidenceSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
  return slug || 'unnamed-test';
}

/**
 * Waits until the spawned process responds to `/api/health`.
 */
async function waitForHealth(
  baseUrl: string,
  process: ChildProcess,
  output: CapturedProcessOutput
): Promise<void> {
  const deadline = Date.now() + 20_000;
  let attempts = 0;
  let lastHealth = 'no response';

  while (Date.now() < deadline) {
    if (process.exitCode !== null) {
      throw new Error(
        `NanoCore exited before health check passed: ${process.exitCode}\nstdout:\n${output.stdout()}\nstderr:\n${output.stderr()}`
      );
    }

    // Another test can have taken the port meanwhile. Its Core answers too, and can end at any time.
    if (!output.stdout().includes(new URL(baseUrl).host)) {
      await sleep(50);
      continue;
    }

    try {
      attempts += 1;
      const response = await fetch(`${baseUrl}/api/health`);
      lastHealth = `HTTP ${response.status}`;

      if (response.ok) {
        return;
      }
    } catch (error) {
      lastHealth = error instanceof Error ? error.name : typeof error;
      if (
        error instanceof Error &&
        typeof error.cause === 'object' &&
        error.cause !== null &&
        'code' in error.cause &&
        typeof error.cause.code === 'string'
      ) {
        lastHealth += ` (${error.cause.code})`;
      }
    }

    await sleep(100);
  }

  throw new Error(
    `Timed out waiting for NanoCore health check. attempts=${attempts}; last=${lastHealth}; childExit=${process.exitCode}; childSignal=${process.signalCode}`
  );
}

/**
 * Terminates a spawned NanoCore process within explicit TERM and KILL deadlines.
 *
 * @param process Positive-PID child recorded by this fixture's spawn call.
 * @throws {Error} When signal delivery fails or the child remains live after both deadlines.
 */
async function stopProcess(process: ChildProcess): Promise<void> {
  await terminateProcessWithSignals(process, ['SIGTERM', 'SIGKILL']);
}

/** Immediately kills a spawned NanoCore process and waits for exit within an explicit deadline. */
async function killProcess(process: ChildProcess): Promise<void> {
  await terminateProcessWithSignals(process, ['SIGKILL']);
}

/** Delivers the bounded signal sequence only to the child recorded at fixture spawn. */
async function terminateProcessWithSignals(
  process: ChildProcess,
  signals: NodeJS.Signals[]
): Promise<void> {
  for (const signal of signals) {
    if (process.exitCode !== null || process.signalCode !== null) return;
    const delivered = process.kill(signal);
    if (!delivered && process.exitCode === null && process.signalCode === null) {
      throw new Error(
        `NanoCore harness could not deliver ${signal} to its positive child PID ${process.pid}.`
      );
    }
    // Core owns a 5-second shutdown deadline; allow signal delivery and scheduling
    // before escalation so the fixture does not truncate orderly Audit/storage close.
    if (await waitForProcessExit(process, signal === 'SIGTERM' ? 10_000 : 2_000)) return;
  }
  throw new Error(
    `NanoCore harness child PID ${process.pid} remained alive after the ${signals.join(' and ')} cleanup deadlines.`
  );
}

/** Waits for a direct child exit without treating a cleanup deadline as success. */
async function waitForProcessExit(process: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (process.exitCode !== null || process.signalCode !== null) return true;
  return await new Promise((resolve) => {
    const timeout = setTimeout(() => {
      process.off('exit', exited);
      resolve(false);
    }, timeoutMs);
    const exited = () => {
      clearTimeout(timeout);
      resolve(true);
    };
    process.once('exit', exited);
  });
}

/**
 * Finds an available localhost TCP port.
 */
export async function findOpenPort(): Promise<number> {
  const { createServer } = await import('node:net');

  return await new Promise((resolvePort, reject) => {
    const server = createServer();

    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();

      if (typeof address !== 'object' || address === null) {
        reject(new Error('Failed to allocate an open port.'));
        return;
      }

      server.close(() => resolvePort(address.port));
    });
  });
}

/**
 * Waits for the requested duration.
 */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
