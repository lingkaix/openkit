import { type ChildProcessByStdio, execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, statSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify, stripVTControlCharacters } from 'node:util';
import { createCoreClient } from '@openkit/core-client';
import { allocateEntityId } from '@openkit/protocol';
import { type Page, test } from '@playwright/test';
import { type Core, mergeBootConfig } from '../../../nanocore/src/test-support/core-process.js';
import { releaseHostPorts } from '../../../nanocore/src/test-support/host-port.js';
import {
  admitConversations,
  configureModelProvider,
  type ModelProvider,
  startModelProvider,
} from '../../../nanocore/src/test-support/model-provider-stub.js';
import type { OutsideHost } from '../../../nanocore/src/test-support/outside-host.js';
import { type LocalDemoSetup, setupLocalDemo } from './demo-data.js';
import {
  configureSimulatorInference,
  FIXTURE_ASSISTANT_ANSWER,
  startFixtureAssistantProvider,
} from './simulator-inference.js';
import {
  applyServerRuntimeOriginPolicy,
  configureStandInHost,
  reconnectStandInHost,
  type StandInOwner,
  type StandInWorkers,
  startStandInModel,
  startStandInWorkers,
} from './stand-in-workers.js';

export { bindTeamEcho, holdTurn } from './stand-in-workers.js';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const repoRoot = resolve(webRoot, '../..');
const nanoCoreRoot = join(repoRoot, 'apps', 'nanocore');
const nanoCoreEntry = join(nanoCoreRoot, 'dist', 'index.js');
const nanoCoreOperatorEntry = join(nanoCoreRoot, 'dist', 'openkit-operator.js');
const PORT_START_ATTEMPTS = 3;
const OPERATOR_BOOTSTRAP_TIMEOUT_MS = 15_000;
const OPERATOR_STDOUT_CAP = 64_000;
const OPERATOR_STDERR_CAP = 16_000;
const CORE_DIAGNOSTIC_LOG_CAP = 24_000;
const useWebProcessGroup = process.platform !== 'win32';
const gatewaySeedPending = new WeakSet<IsolatedWebStack>();
type HarnessChildProcess = ChildProcessByStdio<null, Readable, Readable>;

/** Running isolated Vite dev server owned by a test stack. */
export interface IsolatedWebDevServer {
  /** Web HTTP base URL. */
  webUrl: string;
  /** Positive process id recorded when this helper spawned the Web server launcher. */
  webPid: number;
  /** Stops the spawned Web server launcher and its detached POSIX process group. */
  stop(): Promise<void>;
}

/** True for NanoCore HTTP request lines that already carry the response status. */
function isCoreHttpStatusLine(line: string): boolean {
  return /\bhttp\.server\.request\b/.test(line) && /\bstatus=\d{3}\b/.test(line);
}

/** True for warn, warning, error, and boot-failure lines that can explain a non-2xx. */
function isCoreWarnOrErrorLine(line: string): boolean {
  return (
    /\b(?:warn(?:ing)?|error|failed)\b/i.test(line) ||
    /\breplaced_error\b/.test(line) ||
    /\bcritical phase\b/.test(line)
  );
}

/** Masks token-shaped and secret-shaped values before a diagnostic line can enter CI logs. */
function redactCoreDiagnosticLine(line: string): string {
  return line
    .replace(/\b(authorization\s*[:=]\s*).+$/gi, '$1[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bToken:\s*\S+/g, 'Token: [redacted]')
    .replace(
      /\b((?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|password|passwd|secret|token)\s*[:=]\s*)(["']?)[^\s"',}]+/gi,
      '$1$2[redacted]'
    )
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\b/g, '[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|okt_|okw_|sk-)[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/([a-z]+:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@');
}

/**
 * Running isolated web e2e stack.
 */
export interface IsolatedWebStack {
  /** Positive process id recorded when this fixture spawned NanoCore. */
  corePid: number;
  /** Core HTTP base URL. */
  coreUrl: string;
  /** Temporary NanoCore data root. */
  dataRoot: string;
  /** Demo Workspace created through the running Core. */
  demo: LocalDemoSetup | null;
  /** Stand-in Host that runs Worker Turns, when the stack prepared one. */
  host: OutsideHost | null;
  /** Owner session of a server-mode stack that prepared Workers. */
  owner: StandInOwner | null;
  /** Stand-in model provider used by Core/Worker Turns, when the stack prepared one. */
  provider: ModelProvider | null;
  /** Web HTTP base URL. */
  webUrl: string;
  /** Positive process id recorded when this fixture spawned the Web server launcher. */
  webPid: number;
  /** Restarts only NanoCore on the stack's existing port and data root. `whileStopped` can change the data root. */
  restartCore(whileStopped?: () => Promise<void>): Promise<void>;
  /** Stops all spawned processes and removes every stack-owned temporary root. */
  stop(): Promise<void>;
  /** Recent redacted Core HTTP status lines and warn or error lines. */
  coreLog(): string;
}

/**
 * Options for an isolated web e2e stack.
 */
export interface IsolatedWebStackOptions {
  /** Optional pre-created data root that remains owned and removed by the stack. */
  dataRoot?: string;
  /** NanoCore mode. */
  mode?: 'local' | 'server';
  /** Whether the simulator should be used. */
  useSimulator?: boolean;
  /** Confirms context Policy as the local fixture owner and supplies a loopback Assistant provider. */
  withAssistant?: boolean;
  /** Seed the same Gateway routes as the demo without creating a local identity. */
  withGateway?: boolean;
  /**
   * Server mode only. Bootstraps the owner, enrolls a stand-in Host, and prepares the Worker
   * environment so a Task Turn can run. Existing server cases that still own first bootstrap
   * leave this unset.
   */
  withWorkers?: boolean;
}

/** Owner identity created by the disposable server bootstrap ceremony. */
export interface ServerBootstrapOwner {
  /** Owner Browser sign-in email. */
  email: string;
  /** Owner display name. */
  name: string;
  /** Owner Browser sign-in password. */
  password: string;
}

/**
 * Starts NanoCore and Vite dev server on dynamic ports.
 *
 * Sets `VITE_CORE_BASE_URL` so the rebuilt SPA talks to the spawned NanoCore
 * (relative `/api` still proxies via `vite.config.ts` when the env is unset).
 * Both listeners retry bounded distinct probed ports after an early exit. Web candidates
 * are selected before Core boots so server-mode auth/CORS configuration can trust the final Web origin.
 *
 * The start prepares a case, and its length follows the load of the machine. It therefore does not use
 * up the time limit of the case: the limit moves by the time that the start took.
 *
 * @param options Stack options.
 * @returns Running stack metadata and cleanup function.
 */
export async function startIsolatedWebStack(
  options: IsolatedWebStackOptions = {}
): Promise<IsolatedWebStack> {
  const started = performance.now();
  const stack = await startStack(options);
  const limit = test.info().timeout;
  // Zero means no limit.
  if (limit > 0) test.setTimeout(limit + Math.ceil(performance.now() - started));
  return stack;
}

async function startStack(options: IsolatedWebStackOptions): Promise<IsolatedWebStack> {
  await assertRetrievalKernel();
  await assertNanoCoreBuilt();

  const startupPorts = await findOpenPorts(PORT_START_ATTEMPTS * 2);
  const corePorts = startupPorts.slice(0, PORT_START_ATTEMPTS);
  const webPorts = startupPorts.slice(PORT_START_ATTEMPTS);
  const stackRoot = await mkdtemp(join(tmpdir(), 'openkit-web-e2e-'));
  const dataRoot = options.dataRoot ?? join(stackRoot, 'data-root');
  const fixtureRoot = join(stackRoot, 'fixture');
  const cleanupRoots = new Map<string, { dev: number; ino: number }>();
  cleanupRoots.set(stackRoot, lstatSync(stackRoot));
  /** Removes only the directory incarnation captured at creation or explicit caller transfer. */
  const removeCleanupRoot = async (root: string, identity: { dev: number; ino: number }) => {
    const current = lstatSync(root, { throwIfNoEntry: false });
    if (!current?.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino)
      return;
    await rm(root, { force: true, recursive: true });
  };
  const webUrls = webPorts.map((port) => `http://127.0.0.1:${port}`);
  const mode = options.mode ?? 'local';
  let corePort = corePorts[0]!;
  let coreUrl = `http://127.0.0.1:${corePort}`;
  let webUrl = webUrls[0]!;
  let demo: LocalDemoSetup | null = null;
  let workers: StandInWorkers | null = null;
  let pendingWorkerHost: Pick<OutsideHost, 'disconnect'> | undefined;
  let workerProvider: ModelProvider | undefined;
  let hostPortReserved = false;
  let assistantProvider: Awaited<ReturnType<typeof startFixtureAssistantProvider>> | undefined;
  let administrationProvider: ModelProvider | undefined;
  const prepareWorkers = options.withWorkers === true;
  if (prepareWorkers && mode !== 'server') {
    throw new Error('A Worker Host needs a server-mode Core.');
  }
  const writeServerConfig = async (): Promise<void> => {
    await mergeBootConfig(dataRoot, {
      mode: 'server',
      server: { bind: { host: '127.0.0.1', port: corePort } },
    });
  };

  try {
    await mkdir(dataRoot, { recursive: true });
    if (options.dataRoot) {
      const identity = lstatSync(dataRoot);
      if (identity.isDirectory()) cleanupRoots.set(dataRoot, identity);
    }
    await mkdir(fixtureRoot, { recursive: true });

    if (mode === 'server' && !options.dataRoot) {
      await writeServerConfig();
    }

    if (mode === 'local' && options.withAssistant) {
      assistantProvider = await startFixtureAssistantProvider();
    }
  } catch (error) {
    return await teardownAfterFailure(error, () =>
      teardownIsolatedWebStack({
        processStops: [],
        alwaysCloseHandles: [
          ...(assistantProvider ? [() => assistantProvider!.stop()] : []),
          ...(administrationProvider ? [() => administrationProvider!.close()] : []),
        ],
        removeRoots: [...cleanupRoots].map(
          ([root, identity]) =>
            () =>
              removeCleanupRoot(root, identity)
        ),
      })
    );
  }

  let coreFailureCode: string | undefined;
  let coreInstanceOwnsPort = () => false;
  let publishedCoreLog = '';
  let pendingCoreLog = '';
  let keepCoreDiagnosticContinuation = false;
  const publishCoreDiagnosticLine = (rawLine: string) => {
    const line = stripVTControlCharacters(rawLine);
    const continuation =
      keepCoreDiagnosticContinuation &&
      (/^\s*[}\]]/.test(line) || /^\s+\S/.test(line) || /^\(Use `node --trace-warnings/.test(line));
    if (!isCoreHttpStatusLine(line) && !isCoreWarnOrErrorLine(line) && !continuation) {
      keepCoreDiagnosticContinuation = false;
      return;
    }
    publishedCoreLog = `${publishedCoreLog}${redactCoreDiagnosticLine(line)}\n`.slice(
      -CORE_DIAGNOSTIC_LOG_CAP
    );
    keepCoreDiagnosticContinuation = isCoreWarnOrErrorLine(line) || continuation;
  };
  const appendCoreLog = (bytes: Buffer) => {
    pendingCoreLog += bytes.toString('utf8');
    const lines = pendingCoreLog.split(/\r?\n/);
    pendingCoreLog = lines.pop() ?? '';
    for (const line of lines) publishCoreDiagnosticLine(line);
  };
  const readCoreLog = () => {
    if (!pendingCoreLog) return publishedCoreLog;
    const pending = stripVTControlCharacters(pendingCoreLog);
    if (!isCoreHttpStatusLine(pending) && !isCoreWarnOrErrorLine(pending)) return publishedCoreLog;
    return `${publishedCoreLog}${redactCoreDiagnosticLine(pending)}\n`.slice(
      -CORE_DIAGNOSTIC_LOG_CAP
    );
  };
  /** Recognizes this Core child's bound App listener and safe boot failure phases. Raw Core output stays unpublished. */
  const spawnCore = (): HarnessChildProcess => {
    coreFailureCode = undefined;
    const explicitRetrievalKernel = resolveExplicitRetrievalKernel(process.env);
    const coreEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(explicitRetrievalKernel
        ? { [RETRIEVAL_KERNEL_EXECUTABLE_ENV]: explicitRetrievalKernel }
        : {}),
      ...(mode === 'server'
        ? { BETTER_AUTH_SECRET: 'openkit-web-e2e-server-secret-at-least-32-characters' }
        : {}),
      OPENKIT_CORE_MODE: mode,
      OPENKIT_DATA_ROOT: dataRoot,
      PORT: String(corePort),
    };
    delete coreEnv.BETTER_AUTH_URL;
    delete coreEnv.BETTER_AUTH_TRUSTED_ORIGINS;
    if (options.useSimulator ?? true) {
      coreEnv.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR = '1';
    } else {
      delete coreEnv.OPENKIT_INTERNAL_SELF_CHECK_EXECUTOR;
    }
    const child = spawn(process.execPath, [nanoCoreEntry], {
      cwd: nanoCoreRoot,
      env: coreEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let ownsPort = false;
    const listenerAnnouncement = `App server is running on ${coreUrl}\n`;
    coreInstanceOwnsPort = () => ownsPort;
    child.stdout.on('data', (bytes: Buffer) => {
      stdout = `${stdout}${bytes.toString('utf8')}`.slice(-4_000);
      if (stripVTControlCharacters(stdout).includes(listenerAnnouncement)) ownsPort = true;
      appendCoreLog(bytes);
    });
    const phases = new Set([
      'config',
      'data-root-layout',
      'instance-lock',
      'migrations',
      'policy-kernel',
      'vault',
      'local-identity',
      'scheduler-restart-recovery',
    ]);
    child.stderr.on('data', (bytes: Buffer) => {
      const phase = bytes.toString('utf8').match(/critical phase "([a-z-]+)"/)?.[1];
      if (phase && phases.has(phase)) coreFailureCode = `boot.critical.${phase}`;
      appendCoreLog(bytes);
    });
    return child;
  };
  let core = spawnCore();
  const web: { child: HarnessChildProcess | null } = { child: null };
  const operator: { child: HarnessChildProcess | null; uncertainStopError: unknown } = {
    child: null,
    uncertainStopError: null,
  };

  /** Stops and replaces only NanoCore while preserving the stack's port and data-root owners. */
  const restartCore = async (whileStopped?: () => Promise<void>): Promise<void> => {
    if (workers) await workers.host.disconnect();
    await stopProcess(core);
    await whileStopped?.();
    core = spawnCore();
    await waitForHttp(`${coreUrl}/api/health`, core, coreInstanceOwnsPort, () => coreFailureCode);
    if (workers) await reconnectStandInHost(workers);
    if (mode === 'local') {
      demo = await setupLocalDemo(coreUrl);
    }
  };

  /** Stops every spawned process and removes the exact roots owned by this stack. */
  const stop = async (): Promise<void> => {
    const activeWorkers = workers;
    const activeWebChild = web.child;
    const activeOperatorChild = operator.child;
    const activeOperatorUncertainStop = operator.uncertainStopError;
    const activePendingWorkerHost = pendingWorkerHost;
    const activeWorkerProvider = workerProvider;
    const activeAssistantProvider = assistantProvider;
    const activeAdministrationProvider = administrationProvider;
    await teardownIsolatedWebStack({
      processStops: [
        () => stopProcess(core),
        ...(activeWebChild
          ? [() => stopProcess(activeWebChild, useWebProcessGroup ? activeWebChild.pid : undefined)]
          : []),
        ...(activeOperatorUncertainStop !== null
          ? [() => Promise.reject(activeOperatorUncertainStop)]
          : activeOperatorChild
            ? [
                () =>
                  stopProcess(
                    activeOperatorChild,
                    useWebProcessGroup ? activeOperatorChild.pid : undefined
                  ),
              ]
            : []),
      ],
      ...(activePendingWorkerHost
        ? { hostStops: [() => activePendingWorkerHost.disconnect()] }
        : {}),
      alwaysCloseHandles: [
        ...(activeWorkerProvider ? [() => activeWorkerProvider.close()] : []),
        ...(activeAssistantProvider ? [() => activeAssistantProvider.stop()] : []),
        ...(activeAdministrationProvider ? [() => activeAdministrationProvider.close()] : []),
      ],
      ...(activeWorkers
        ? {
            workers: {
              stop: () => activeWorkers.stop(),
              disconnect: () => activeWorkers.host.disconnect(),
              closeProvider: () => activeWorkers.provider.close(),
            },
          }
        : {}),
      removeRoots: [...cleanupRoots].map(
        ([root, identity]) =>
          () =>
            removeCleanupRoot(root, identity)
      ),
      ...(hostPortReserved
        ? {
            releasePreHandoffHostPorts: () => {
              hostPortReserved = false;
              releaseHostPorts();
            },
          }
        : {}),
    });
  };

  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await waitForHttp(
          `${coreUrl}/api/health`,
          core,
          coreInstanceOwnsPort,
          () => coreFailureCode
        );
        break;
      } catch (error) {
        if ((core.exitCode === null && core.signalCode === null) || attempt + 1 >= corePorts.length)
          throw error;
        corePort = corePorts[attempt + 1]!;
        coreUrl = `http://127.0.0.1:${corePort}`;
        if (mode === 'server' && !options.dataRoot) await writeServerConfig();
        core = spawnCore();
      }
    }
    if (prepareWorkers) {
      await stopProcess(core);
      workerProvider = await startStandInModel();
      const place = await configureStandInHost(dataRoot);
      hostPortReserved = true;
      core = spawnCore();
      await waitForHttp(`${coreUrl}/api/health`, core, coreInstanceOwnsPort, () => coreFailureCode);
      workers = await startStandInWorkers(coreUrl, dataRoot, place, workerProvider, webUrls, {
        onHost: (host) => {
          pendingWorkerHost = host;
        },
      });
      pendingWorkerHost = undefined;
      workerProvider = undefined;
      hostPortReserved = false;
      demo = await setupLocalDemo(coreUrl, workers.owner.session);
    }
    if (mode === 'local') {
      const liveCore = runningCore(coreUrl, dataRoot);
      if (options.useSimulator ?? true) {
        await configureSimulatorInference(liveCore, {}, assistantProvider?.baseUrl);
      }
      if (options.withAssistant) {
        administrationProvider = await startModelProvider();
        await configureModelProvider(liveCore, {}, administrationProvider);
      }
      demo = await setupLocalDemo(coreUrl);
    }
    if (administrationProvider) {
      try {
        await admitConversations(runningCore(coreUrl, dataRoot), administrationProvider, {
          userId: '',
          email: '',
          session: {},
        });
      } catch (error) {
        const seen = administrationProvider.requests.map((request) => request.body?.model);
        throw new Error(
          `Conversation Policy admission failed after ${seen.length} model requests (${seen.join(', ') || 'none'}): ${error instanceof Error ? error.message : String(error)}`
        );
      }
      administrationProvider.answer = () => ({ text: FIXTURE_ASSISTANT_ANSWER });
    }
    ({ webUrl } = await launchWebDevServer({
      coreUrl,
      webPorts,
      onChild: (child) => {
        web.child = child;
      },
    }));
    if (mode === 'server' && !prepareWorkers && !options.dataRoot) {
      await stopProcess(core);
      await setInitialServerBrowserOrigin(dataRoot, webUrl, {
        onChild: (child) => {
          operator.child = child;
        },
        onStopConfirmed: () => {
          operator.child = null;
          operator.uncertainStopError = null;
        },
        onUncertainStop: (stopError) => {
          operator.uncertainStopError = stopError;
        },
      });
      core = spawnCore();
      await waitForHttp(`${coreUrl}/api/health`, core, coreInstanceOwnsPort, () => coreFailureCode);
    }
  } catch (error) {
    return await teardownAfterFailure(error, stop);
  }

  if (
    core.pid === undefined ||
    core.pid <= 0 ||
    web.child?.pid === undefined ||
    web.child.pid <= 0
  ) {
    return await teardownAfterFailure(
      new Error('Isolated Web stack could not record positive Core and Web child process ids.'),
      stop
    );
  }
  const stack: IsolatedWebStack = {
    corePid: core.pid,
    coreUrl,
    dataRoot,
    demo,
    host: workers?.host ?? null,
    owner: workers?.owner ?? null,
    provider: workers?.provider ?? null,
    webPid: web.child.pid,
    webUrl,
    restartCore,
    stop,
    coreLog: readCoreLog,
  };
  if (mode === 'server' && options.withGateway === true) {
    gatewaySeedPending.add(stack);
  }
  return stack;
}

/**
 * Starts the isolated Vite dev server against an existing Core URL in its own POSIX process group
 * so teardown terminates wrapper-spawned Vite descendants cleanly.
 */
export async function startIsolatedWebDevServer(options: {
  coreUrl: string;
  fixtureRoot?: string;
  webPorts: readonly number[];
}): Promise<IsolatedWebDevServer> {
  const spawned: { child: HarnessChildProcess | null } = { child: null };
  try {
    const started = await launchWebDevServer({
      coreUrl: options.coreUrl,
      webPorts: options.webPorts,
      onChild: (next) => {
        spawned.child = next;
      },
    });
    if (started.child.pid === undefined || started.child.pid <= 0) {
      throw new Error('Isolated Web server could not record a positive child process id.');
    }
    const webPid = started.child.pid;
    return {
      webUrl: started.webUrl,
      webPid,
      stop: () => stopProcess(started.child, useWebProcessGroup ? webPid : undefined),
    };
  } catch (error) {
    return await teardownAfterFailure(error, async () => {
      if (spawned.child) {
        await stopProcess(spawned.child, useWebProcessGroup ? spawned.child.pid : undefined);
      }
    });
  }
}

async function launchWebDevServer(options: {
  coreUrl: string;
  webPorts: readonly number[];
  onChild?: (child: HarnessChildProcess | null) => void;
}): Promise<{ child: HarnessChildProcess; webUrl: string }> {
  const { coreUrl, webPorts, onChild } = options;
  if (webPorts.length === 0) {
    throw new Error('Isolated Web server requires at least one candidate port.');
  }
  for (let attempt = 0; attempt < webPorts.length; attempt += 1) {
    const webPort = webPorts[attempt]!;
    const webUrl = `http://127.0.0.1:${webPort}`;
    const webChild = spawn(
      'pnpm',
      [
        '--filter',
        '@openkit/web',
        'dev',
        '--host',
        '127.0.0.1',
        '--port',
        String(webPort),
        '--strictPort',
      ],
      {
        cwd: repoRoot,
        detached: useWebProcessGroup,
        env: {
          ...process.env,
          OPENKIT_WEB_E2E: '1',
          VITE_CORE_BASE_URL: coreUrl,
          VITE_CORE_URL: coreUrl,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    onChild?.(webChild);
    let webStdout = '';
    let webStderr = '';
    let webFailureCode = 'web.reason-unavailable';
    let webInstanceOwnsPort = false;
    webChild.stdout.on('data', (bytes: Buffer) => {
      webStdout = `${webStdout}${bytes.toString('utf8')}`.slice(-4_000);
      if (stripVTControlCharacters(webStdout).includes(`http://127.0.0.1:${webPort}/`)) {
        webInstanceOwnsPort = true;
      }
    });
    webChild.stderr.on('data', (bytes: Buffer) => {
      webStderr = `${webStderr}${bytes.toString('utf8')}`.slice(-4_000);
      if (webStderr.includes(`Port ${webPort} is already in use`))
        webFailureCode = 'web.listener-in-use';
      else if (webStderr.includes('vite:command-lock')) webFailureCode = 'web.command-lock';
    });
    const webOwnsPort = () => webInstanceOwnsPort;
    const webFailureDetail = () => webFailureCode;
    try {
      await waitForHttp(webUrl, webChild, webOwnsPort, webFailureDetail);
      await waitForHttp(`${webUrl}/src/main.tsx`, webChild, webOwnsPort, webFailureDetail);
      return { child: webChild, webUrl };
    } catch (error) {
      if (
        (webChild.exitCode === null && webChild.signalCode === null) ||
        attempt + 1 >= webPorts.length
      )
        throw error;
      await stopProcess(webChild, useWebProcessGroup ? webChild.pid : undefined);
      onChild?.(null);
    }
  }
  throw new Error('Isolated Web server failed to start.');
}

/**
 * Completes the disposable server's first-owner bootstrap through the public operation.
 *
 * The stack-owned emission file is ephemeral test material. The returned administrator
 * token is never retained; only the created owner id crosses this boundary.
 *
 * @param stack Running isolated server stack.
 * @param owner Owner identity to create.
 * @returns Created owner user id.
 */
export async function completeServerBootstrap(
  stack: IsolatedWebStack,
  owner: ServerBootstrapOwner
): Promise<string> {
  return (await bootstrapOwner(stack, owner)).ownerUserId;
}

/** Starts a server-mode stack whose stand-in Host can run Worker Turns. */
export function startWorkerWebStack(): Promise<IsolatedWebStack> {
  return startIsolatedWebStack({ mode: 'server', withWorkers: true });
}

/** Cookie of the owner that a Worker stack bootstrapped. */
export function ownerCookie(stack: IsolatedWebStack): { cookie: string } {
  const cookie = stack.owner?.session.cookie;
  if (!cookie) throw new Error('The server stack created no owner session.');
  return { cookie };
}

/** Signs the bootstrapped owner into the browser of a Worker stack. */
export async function signInStandInOwner(stack: IsolatedWebStack, page: Page): Promise<void> {
  const owner = stack.owner;
  if (!owner) throw new Error('The server stack created no owner session.');
  const cookie = owner.session.cookie;
  if (cookie) {
    await page.context().addCookies(
      cookie.split('; ').flatMap((part) => {
        const eq = part.indexOf('=');
        if (eq <= 0) return [];
        return [{ name: part.slice(0, eq), value: part.slice(eq + 1), url: stack.webUrl }];
      })
    );
  }
  await page.goto(stack.webUrl);
  const workspace = page.getByRole('main', { name: 'Workspace' });
  const email = page.getByRole('textbox', { name: 'Email' });
  await Promise.race([workspace.waitFor(), email.waitFor()]);
  if (await workspace.isVisible()) return;
  await email.fill(owner.email);
  await page.getByLabel('Password').fill(owner.password);
  await page.getByRole('button', { name: 'Sign in' }).last().click();
  await workspace.waitFor();
}

/** The browser acts as the signed-in administrator. The separate client only reads persisted state. */
export async function signInWithSupplyOperator(stack: IsolatedWebStack, page: Page) {
  const owner = {
    name: 'Supply owner',
    email: `${randomUUID()}@example.test`,
    password: randomUUID(),
  };
  const issued = await bootstrapOwner(stack, owner);
  const reader = createCoreClient({
    baseUrl: stack.coreUrl,
    headers: { authorization: `Bearer ${issued.token}` },
  });
  const session = await page.request.post(`${stack.coreUrl}/api/auth/sign-in/email`, {
    data: { email: owner.email, password: owner.password },
  });
  if (!session.ok()) throw new Error(`Fixture owner sign-in failed with HTTP ${session.status()}.`);
  if (gatewaySeedPending.delete(stack)) {
    const cookie = session
      .headersArray()
      .filter((header) => header.name.toLowerCase() === 'set-cookie')
      .map((header) => header.value.split(';')[0])
      .join('; ');
    await configureSimulatorInference(runningCore(stack.coreUrl, stack.dataRoot), { cookie });
  }
  const client = createCoreClient({
    baseUrl: stack.coreUrl,
    fetch: async (url, init) => {
      const request = new Request(url, init);
      const response = await page.request.fetch(request.url, {
        method: request.method,
        headers: { ...Object.fromEntries(request.headers), origin: stack.webUrl },
        ...(request.body ? { data: await request.text() } : {}),
      });
      return new Response(await response.body(), {
        status: response.status(),
        headers: response.headers(),
      });
    },
  });
  return { client, reader };
}

async function bootstrapOwner(stack: IsolatedWebStack, owner: ServerBootstrapOwner) {
  const refused = await fetch(`${stack.coreUrl}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(owner),
  });
  await refused.body?.cancel();
  if (refused.status !== 403) {
    throw new Error(`Pre-bootstrap signup must refuse; received ${refused.status}.`);
  }

  const emission = await readFile(
    join(stack.dataRoot, 'server', 'files', 'auth', 'bootstrap-token.txt'),
    'utf8'
  );
  const token = /^Token: (\S+)$/m.exec(emission)?.[1];
  if (!token) throw new Error('Disposable server bootstrap emission is unavailable.');

  const response = await fetch(`${stack.coreUrl}/api/app/operations/bootstrap.consume`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token,
      ownerUserId: allocateEntityId('usr'),
      displayName: owner.name,
      email: owner.email,
      password: owner.password,
      tokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    }),
  });
  if (response.status !== 201) {
    await response.body?.cancel();
    throw new Error(`Public server bootstrap must succeed; received ${response.status}.`);
  }

  const body = (await response.json()) as {
    token?: unknown;
    record?: { ownerUserId?: unknown; tokenId?: unknown };
  };
  const ownerUserId = body.record?.ownerUserId;
  if (typeof ownerUserId !== 'string' || ownerUserId.length === 0) {
    throw new Error('Public server bootstrap did not return a created owner.');
  }
  const tokenId = body.record?.tokenId;
  if (typeof tokenId !== 'string' || typeof body.token !== 'string')
    throw new Error('Public server bootstrap did not return administrator access.');
  await applyServerRuntimeOriginPolicy(
    runningCore(stack.coreUrl, stack.dataRoot),
    { authorization: `Bearer ${body.token}` },
    [stack.webUrl],
    stack.coreUrl
  );
  return { ownerUserId, tokenId, token: body.token };
}

/** One in-flight kernel build. A later stack waits for it instead of starting another. */
let retrievalKernelPreflight: Promise<void> | null = null;

const RETRIEVAL_KERNEL_EXECUTABLE_ENV = 'OPENKIT_RETRIEVAL_KERNEL_EXECUTABLE';
const RETRIEVAL_KERNEL_NO_BUILD_ENV = 'OPENKIT_RETRIEVAL_KERNEL_NO_BUILD';
const PACKAGED_RETRIEVAL_KERNEL = '/usr/local/bin/retrieval-kernel';

/**
 * The executable NanoCore resolves: a packaged binary, otherwise the workspace
 * debug build from `pnpm --filter @openkit/retrieval-kernel build`.
 */
function retrievalKernelCandidates(root = repoRoot): string[] {
  return [PACKAGED_RETRIEVAL_KERNEL, join(root, 'target', 'debug', 'retrieval-kernel')];
}

/** True when the path is an executable regular file or a symlink to one. */
function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** True when NanoCore can spawn the retrieval executable. */
async function retrievalKernelReady(root = repoRoot): Promise<boolean> {
  for (const candidate of retrievalKernelCandidates(root)) {
    try {
      await access(candidate);
      return true;
    } catch {
      // Try the next candidate.
    }
  }
  return false;
}

/** Validates an explicit retrieval kernel executable and returns its resolved absolute path. */
function resolveExplicitRetrievalKernel(env: NodeJS.ProcessEnv): string | undefined {
  const explicit = env[RETRIEVAL_KERNEL_EXECUTABLE_ENV]?.trim();
  if (!explicit) return undefined;
  const resolved = resolve(explicit);
  if (!isExecutableFile(resolved)) {
    throw new Error(
      `${RETRIEVAL_KERNEL_EXECUTABLE_ENV} is set to ${resolved}, which is not an executable retrieval kernel. Isolated e2e cannot start.`
    );
  }
  return resolved;
}

function retrievalKernelNoBuild(env: NodeJS.ProcessEnv): boolean {
  const value = env[RETRIEVAL_KERNEL_NO_BUILD_ENV];
  return value === '1' || value === 'true';
}

/**
 * Builds the retrieval kernel once when isolated e2e has no executable.
 * A missing kernel makes task.start return 409 recovery_required.
 *
 * @throws {Error} When the existing package build fails or still produces no executable.
 */
export async function assertRetrievalKernel({
  root = repoRoot,
  env = process.env,
}: {
  root?: string;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<void> {
  if (resolveExplicitRetrievalKernel(env)) return;
  if (await retrievalKernelReady(root)) return;
  if (retrievalKernelNoBuild(env)) {
    throw new Error(
      `Retrieval kernel executable is missing and ${RETRIEVAL_KERNEL_NO_BUILD_ENV} is set. Set ${RETRIEVAL_KERNEL_EXECUTABLE_ENV} to an executable retrieval-kernel path. Isolated e2e cannot start.`
    );
  }
  retrievalKernelPreflight ??= buildRetrievalKernel().finally(() => {
    retrievalKernelPreflight = null;
  });
  await retrievalKernelPreflight;
  if (await retrievalKernelReady(root)) return;
  throw new Error(
    'Retrieval kernel executable is missing after `pnpm --filter @openkit/retrieval-kernel build`. Isolated e2e cannot start.'
  );
}

/** Runs the repository's retrieval-kernel package build and stops on a non-zero exit. */
function buildRetrievalKernel(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('pnpm', ['--filter', '@openkit/retrieval-kernel', 'build'], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
    child.once('error', () => {
      reject(
        new Error(
          'Could not start `pnpm --filter @openkit/retrieval-kernel build`. Isolated e2e cannot start without the retrieval executable.'
        )
      );
    });
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(
        new Error(
          `Retrieval kernel build failed (${signal ?? `exit ${code ?? 'unknown'}`}). Isolated e2e cannot start.`
        )
      );
    });
  });
}

/** Optional hooks for deterministic lifecycle testing of the stopped-server operator step. */
export interface SetInitialServerBrowserOriginOps {
  readonly timeoutMs?: number;
  readonly spawnChild?: (
    command: string,
    args: readonly string[],
    options: {
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
      readonly detached: boolean;
      readonly stdio: ['ignore', 'pipe', 'pipe'];
    }
  ) => HarnessChildProcess;
  readonly stopChild?: (child: StoppableChildProcess, processGroupId?: number) => Promise<void>;
  readonly onChild?: (child: HarnessChildProcess) => void;
  readonly onStopConfirmed?: () => void;
  readonly onUncertainStop?: (error: unknown) => void;
}

/**
 * Runs the documented stopped-server operator command to configure the initial browser origin,
 * bounded inside the startup budget with positive process-exit confirmation before returning.
 */
export async function setInitialServerBrowserOrigin(
  dataRoot: string,
  origin: string,
  ops?: SetInitialServerBrowserOriginOps
): Promise<void> {
  const timeoutMs = ops?.timeoutMs ?? OPERATOR_BOOTSTRAP_TIMEOUT_MS;
  const spawnChild = ops?.spawnChild ?? spawn;
  const stopChild = ops?.stopChild ?? stopProcess;
  const child = spawnChild(
    process.execPath,
    [
      nanoCoreOperatorEntry,
      'bootstrap',
      'set-browser-origin',
      '--data-root',
      dataRoot,
      '--origin',
      origin,
      '--request-id',
      randomUUID(),
    ],
    {
      cwd: nanoCoreRoot,
      env: { ...process.env, OPENKIT_CORE_MODE: 'server' },
      detached: useWebProcessGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  ops?.onChild?.(child);
  const processGroupId =
    useWebProcessGroup && child.pid !== undefined && child.pid > 0 ? child.pid : undefined;
  const confirmStopped = async (): Promise<void> => {
    try {
      await stopChild(child, processGroupId);
      ops?.onStopConfirmed?.();
    } catch (stopError) {
      ops?.onUncertainStop?.(stopError);
      throw stopError;
    }
  };

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer | string) => {
    if (stdout.length < OPERATOR_STDOUT_CAP) {
      stdout = `${stdout}${chunk.toString()}`.slice(0, OPERATOR_STDOUT_CAP);
    }
  });
  child.stderr?.on('data', (chunk: Buffer | string) => {
    if (stderr.length < OPERATOR_STDERR_CAP) {
      stderr = `${stderr}${chunk.toString()}`.slice(0, OPERATOR_STDERR_CAP);
    }
  });

  type OperatorOutcome =
    | {
        readonly kind: 'closed';
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }
    | { readonly kind: 'error'; readonly error: unknown }
    | { readonly kind: 'timeout' };

  const outcome = await new Promise<OperatorOutcome>((resolveOutcome) => {
    let settled = false;
    const finish = (next: OperatorOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off?.('error', onError);
      child.off?.('close', onClose);
      resolveOutcome(next);
    };
    const onError = (error: unknown) => finish({ kind: 'error', error });
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish({ kind: 'closed', code, signal });
    const timer = setTimeout(() => finish({ kind: 'timeout' }), timeoutMs);
    timer.unref?.();
    child.once('error', onError);
    child.once('close', onClose);
  });

  if (outcome.kind === 'error') {
    if (child.pid !== undefined && child.pid > 0) {
      try {
        await confirmStopped();
      } catch (stopError) {
        throw combineFailureWithTeardownError(outcome.error, stopError);
      }
    } else {
      ops?.onStopConfirmed?.();
    }
    throw outcome.error;
  }

  if (outcome.kind === 'timeout') {
    const timeoutError = new Error(
      `openkit-operator bootstrap set-browser-origin timed out after ${timeoutMs}ms.`
    );
    try {
      await confirmStopped();
    } catch (stopError) {
      throw combineFailureWithTeardownError(timeoutError, stopError);
    }
    throw timeoutError;
  }

  if (outcome.code !== 0 || outcome.signal !== null) {
    const exitDetail = stderr.trim() ? `: ${redactCoreDiagnosticLine(stderr.trim())}` : '';
    const exitError = new Error(
      `openkit-operator bootstrap set-browser-origin failed (${outcome.signal ?? `exit ${outcome.code ?? 'unknown'}`})${exitDetail}`
    );
    try {
      await confirmStopped();
    } catch (stopError) {
      throw combineFailureWithTeardownError(exitError, stopError);
    }
    throw exitError;
  }

  await confirmStopped();
  let summary: { status?: string; origin?: string };
  try {
    summary = JSON.parse(stdout.trim()) as { status?: string; origin?: string };
  } catch (error) {
    throw new Error(
      `openkit-operator bootstrap set-browser-origin returned invalid JSON: ${stdout.trim()}`,
      { cause: error }
    );
  }
  if (summary.status !== 'completed' || summary.origin !== origin) {
    throw new Error(
      `openkit-operator bootstrap set-browser-origin did not commit ${origin}: ${stdout.trim()}`
    );
  }
}

/** Reads the recorded build provenance commit, or undefined when the build is unidentified. */
async function readRecordedSourceCommit(identityPath: string): Promise<string | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(identityPath, 'utf8'));
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'sourceCommit' in parsed &&
      typeof parsed.sourceCommit === 'string' &&
      /^[0-9a-f]{40}$/.test(parsed.sourceCommit)
    )
      return parsed.sourceCommit;
  } catch {
    /* An absent or unreadable identity cannot establish provenance either way. */
  }
  return undefined;
}

const execFileAsync = promisify(execFile);

function isFailedGitProcessError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const detail = error as NodeJS.ErrnoException & {
    readonly code?: number | string | undefined;
    readonly signal?: NodeJS.Signals | null | undefined;
  };
  if (typeof detail.code === 'number') return true;
  if (detail.code === 'ENOENT' || detail.code === 'EACCES' || detail.code === 'ENOTDIR')
    return true;
  return typeof detail.signal === 'string';
}

/**
 * Reads the checkout commit, or undefined for a supported Git-free run. Mirrors the writer's
 * ownership check: rev-parse climbs into an enclosing repository, so only an exact canonical
 * root match is a real checkout of that repository — a nested copy stays unidentified.
 */
async function readCheckoutCommit(checkoutRoot: string): Promise<string | undefined> {
  const git = async (...args: string[]): Promise<string | undefined> => {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-c', `safe.directory=${checkoutRoot}`, ...args],
        {
          cwd: checkoutRoot,
          encoding: 'utf8',
        }
      );
      return stdout.trim();
    } catch (error) {
      if (isFailedGitProcessError(error)) return undefined;
      throw error;
    }
  };
  const topLevel = await git('rev-parse', '--show-toplevel');
  if (!topLevel) return undefined;
  if ((await realpath(topLevel)) !== (await realpath(checkoutRoot))) return undefined;
  const commit = await git('rev-parse', '--verify', 'HEAD');
  return commit !== undefined && /^[0-9a-f]{40}$/.test(commit) ? commit : undefined;
}

/**
 * Ensures NanoCore was built before spawning `dist/index.js`, and rejects a build whose recorded
 * source commit differs from the checkout. Unidentified builds stay supported: a dirty or Git-free
 * build records no provenance, and a Git-free checkout offers nothing to compare.
 *
 * @throws {Error} When the NanoCore entry is missing or positively stale against the checkout.
 */
export async function assertNanoCoreBuilt({
  entry = nanoCoreEntry,
  identityPath = join(nanoCoreRoot, 'dist', 'source-build-identity.json'),
  checkoutRoot = repoRoot,
}: {
  entry?: string;
  identityPath?: string;
  checkoutRoot?: string;
} = {}): Promise<void> {
  try {
    await access(entry);
  } catch {
    throw new Error(
      `NanoCore build missing at ${entry}. Run \`pnpm --filter @openkit/nanocore build\` before web e2e.`
    );
  }
  const [recorded, checkout] = await Promise.all([
    readRecordedSourceCommit(identityPath),
    readCheckoutCommit(checkoutRoot),
  ]);
  if (recorded !== undefined && checkout !== undefined && recorded !== checkout)
    throw new Error(
      `NanoCore build at ${entry} was recorded from source commit ${recorded}, but the checkout is ${checkout}. Run \`pnpm --filter @openkit/nanocore build\` before web e2e.`
    );
}

/**
 * Waits for a successful response from this child's listener, aborting requests on exit or deadline.
 *
 * @param url URL to poll.
 * @param process Child process to monitor.
 * @param instanceOwnsListener Proof from this child's post-bind output that it owns the listener.
 * @param failureDetail Optional startup detail that the caller has approved for publication.
 */
async function waitForHttp(
  url: string,
  process: HarnessChildProcess,
  instanceOwnsListener: () => boolean,
  failureDetail?: () => string | undefined
): Promise<void> {
  const deadline = Date.now() + 30_000;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 30_000);
  let onClose = () => {};
  const processClosed = new Promise<void>((resolveClose) => {
    onClose = resolveClose;
    process.once('close', onClose);
  });
  process.once('exit', abort);

  try {
    while (
      !controller.signal.aborted &&
      Date.now() < deadline &&
      process.exitCode === null &&
      process.signalCode === null
    ) {
      const response = await fetch(url, { signal: controller.signal }).catch(() => null);
      // Readiness needs only headers. Do not leave a foreign or slow response body open.
      void response?.body?.cancel().catch(() => {});
      if (
        response?.ok === true &&
        !controller.signal.aborted &&
        Date.now() < deadline &&
        process.exitCode === null &&
        process.signalCode === null &&
        instanceOwnsListener()
      ) {
        return;
      }
      await delay(Math.max(0, Math.min(100, deadline - Date.now())), undefined, {
        signal: controller.signal,
      }).catch(() => {});
    }

    const exitState = process.exitCode ?? process.signalCode;
    if (exitState !== null) {
      // Allow the final stderr bytes to arrive, but never extend the probe deadline.
      await Promise.race([processClosed, sleep(Math.max(0, Math.min(100, deadline - Date.now())))]);
      throw new Error(
        `Process exited before ${url} became ready: ${exitState}; ${failureDetail?.() ?? 'boot.reason-unavailable'}`
      );
    }
    const detail = failureDetail?.();
    throw new Error(`Timed out waiting for ${url}${detail ? `; ${detail}` : ''}.`);
  } finally {
    clearTimeout(timer);
    process.off('exit', abort);
    process.off('close', onClose);
    controller.abort();
  }
}

/** Minimal child-process handle required for process teardown. */
export interface StoppableChildProcess {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit', listener: (...args: unknown[]) => void): this;
  off?(event: 'exit', listener: (...args: unknown[]) => void): this;
}

/** Injectable process-control hooks for deterministic, inert teardown testing. */
export interface StopProcessOps {
  readonly kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * Owned resources released during isolated Web stack teardown.
 *
 * Pre-handoff (`workers` absent, `web.child` absent) owns `workerProvider` and `releasePreHandoffHostPorts`.
 * Post-handoff (`workers` present, before or after `web.child`) transfers provider and host-port ownership to `workers`.
 */
export interface IsolatedWebStackTeardownOwners {
  readonly processStops: readonly (() => Promise<void>)[];
  readonly hostStops?: readonly (() => Promise<void>)[];
  readonly alwaysCloseHandles?: readonly (() => Promise<void>)[];
  readonly workers?: {
    readonly stop: () => Promise<void>;
    readonly disconnect: () => Promise<void>;
    readonly closeProvider: () => Promise<void>;
  };
  readonly removeRoots?: readonly (() => Promise<void>)[];
  readonly releasePreHandoffHostPorts?: () => void;
}

function formatTeardownError(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

/**
 * Combines an originating failure with a teardown failure so neither error is lost.
 */
export function combineFailureWithTeardownError(
  originalError: unknown,
  teardownError: unknown
): AggregateError {
  const teardownErrors =
    teardownError instanceof AggregateError ? teardownError.errors : [teardownError];
  const errors = [originalError, ...teardownErrors];
  return new AggregateError(
    errors,
    `${formatTeardownError(originalError)}; teardown failed: ${teardownErrors.map(formatTeardownError).join('; ')}`
  );
}

/**
 * Runs isolated Web stack teardown: settles every process and Host stop before touching handles,
 * closes independent handles even when an owner stop is uncertain, and removes roots or releases
 * Host ports only when every process and Host owner is positively confirmed stopped.
 */
export async function teardownIsolatedWebStack(
  owners: IsolatedWebStackTeardownOwners
): Promise<void> {
  const processResults = await Promise.allSettled(owners.processStops.map((stopOne) => stopOne()));
  const processErrors = processResults
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);
  const hostResults = await Promise.allSettled(
    (owners.hostStops ?? []).map((stopHost) => stopHost())
  );
  const hostErrors = hostResults
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);
  const allProcessesAndPendingHostsStopped = processErrors.length === 0 && hostErrors.length === 0;

  let workersStoppedCleanly = true;
  const workerErrors: unknown[] = [];
  if (owners.workers) {
    if (allProcessesAndPendingHostsStopped) {
      try {
        await owners.workers.stop();
      } catch (error) {
        workersStoppedCleanly = false;
        if (error instanceof AggregateError) {
          workerErrors.push(...error.errors);
        } else {
          workerErrors.push(error);
        }
      }
    } else {
      const partialWorkerResults = await Promise.allSettled([
        owners.workers.disconnect(),
        owners.workers.closeProvider(),
      ]);
      for (const result of partialWorkerResults) {
        if (result.status === 'rejected') {
          workersStoppedCleanly = false;
          workerErrors.push(result.reason);
        }
      }
    }
  }

  const handleResults = await Promise.allSettled(
    (owners.alwaysCloseHandles ?? []).map((closeOne) => closeOne())
  );
  const handleErrors = handleResults
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);

  const allOwnersStopped = allProcessesAndPendingHostsStopped && workersStoppedCleanly;
  const cleanupErrors: unknown[] = [];
  if (allOwnersStopped) {
    const rootResults = await Promise.allSettled(
      (owners.removeRoots ?? []).map((removeOne) => removeOne())
    );
    for (const result of rootResults) {
      if (result.status === 'rejected') cleanupErrors.push(result.reason);
    }
    if (owners.releasePreHandoffHostPorts) {
      try {
        owners.releasePreHandoffHostPorts();
      } catch (error) {
        cleanupErrors.push(error);
      }
    }
  }

  const allErrors = [
    ...processErrors,
    ...hostErrors,
    ...workerErrors,
    ...handleErrors,
    ...cleanupErrors,
  ];
  if (allErrors.length === 1) {
    throw allErrors[0];
  }
  if (allErrors.length > 1) {
    throw new AggregateError(
      allErrors,
      `Isolated Web stack teardown failed (${allErrors.length} errors): ${allErrors.map(formatTeardownError).join('; ')}`
    );
  }
}

/**
 * Runs teardown after an originating failure and preserves both errors if teardown also rejects.
 */
export async function teardownAfterFailure(
  originalError: unknown,
  teardown: () => Promise<void>
): Promise<never> {
  let teardownError: unknown;
  let teardownFailed = false;
  try {
    await teardown();
  } catch (error) {
    teardownError = error;
    teardownFailed = true;
  }
  if (teardownFailed) {
    throw combineFailureWithTeardownError(originalError, teardownError);
  }
  throw originalError;
}

/**
 * Stops one spawned child process.
 *
 * @param child Child process to stop.
 * @param processGroupId Detached POSIX process-group id when descendants share cleanup ownership.
 * @param ops Optional inert process-control hooks for deterministic testing.
 * @throws When a detached process group remains live or teardown outcome is UNKNOWN.
 */
export async function stopProcess(
  child: StoppableChildProcess,
  processGroupId?: number,
  ops?: StopProcessOps
): Promise<void> {
  const kill =
    ops?.kill ??
    ((pid: number, signal: NodeJS.Signals | 0) => {
      process.kill(pid, signal);
    });
  const now = ops?.now ?? (() => Date.now());
  const wait = ops?.sleep ?? sleep;

  if (processGroupId !== undefined) {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        kill(-processGroupId, signal);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') {
          return;
        }
        if (code === 'EPERM') {
          throw new Error(
            `Detached Web process group teardown outcome is UNKNOWN: EPERM while delivering ${signal}.`,
            { cause: error }
          );
        }
        throw error;
      }

      const deadline = now() + 2_000;
      while (now() < deadline) {
        try {
          kill(-processGroupId, 0);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ESRCH') {
            return;
          }
          if (code === 'EPERM') {
            throw new Error(
              `Detached Web process group teardown outcome is UNKNOWN: EPERM while probing after ${signal}.`,
              { cause: error }
            );
          }
          throw error;
        }
        await wait(10);
      }
    }
    throw new Error(
      'Detached Web process group remained alive after the SIGTERM and SIGKILL cleanup deadlines.'
    );
  }

  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  let onExit: (() => void) | undefined;
  const exited = new Promise<boolean>((resolve) => {
    onExit = () => resolve(true);
    child.once('exit', onExit);
  });
  try {
    child.kill('SIGTERM');
    const terminated = await Promise.race([exited, wait(2_000).then(() => false)]);
    if (terminated || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    child.kill('SIGKILL');
    const killed = await Promise.race([exited, wait(2_000).then(() => false)]);
    if (killed || child.exitCode !== null || child.signalCode !== null) {
      return;
    }

    throw new Error(
      'Child process teardown outcome is UNKNOWN: process did not confirm exit after the SIGTERM and SIGKILL cleanup deadlines.'
    );
  } finally {
    if (onExit) child.off?.('exit', onExit);
  }
}

/**
 * Finds distinct available localhost TCP ports.
 *
 * @param count Number of ports to allocate.
 * @returns Available ports.
 */
async function findOpenPorts(count: number): Promise<number[]> {
  const servers: ReturnType<typeof createServer>[] = [];

  try {
    for (let index = 0; index < count; index += 1) {
      const server = createServer();
      servers.push(server);
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', () => resolveListen());
      });
    }

    return servers.map((server) => {
      const address = server.address();
      if (typeof address !== 'object' || address === null) {
        throw new Error('Could not allocate a TCP port.');
      }
      return address.port;
    });
  } finally {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          })
      )
    );
  }
}

/** Public JSON calls of a Core that this stack already started. */
function runningCore(coreUrl: string, dataRoot: string): Core {
  return {
    dataRoot,
    call: async (operation, input = {}, caller = {}, requestId = randomUUID()) => {
      const response = await fetch(`${coreUrl}/api/app/operations/${operation}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-openkit-request-id': requestId,
          ...caller,
        },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(60_000),
      });
      const raw = await response.text();
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      return { status: response.status, body, raw };
    },
  } as Core;
}

/**
 * Resolves after a delay.
 *
 * @param ms Delay in milliseconds.
 */
async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
