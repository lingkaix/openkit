import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { ensureCanonicalDirectory } from '@openkit/storage';
import { createApp } from './app.js';
import { createBetterAuth, resolveBetterAuthSecret } from './auth/better-auth.js';
import { ensureServerBootstrapTokenForStartup } from './auth/bootstrap-ensure.js';
import { writeServerBootstrapTokenEmission } from './auth/bootstrap-token.js';
import { ensureLocalUserOffMain, readAuthSecurityPostureOffMain } from './auth/identity-storage.js';
import {
  recordBootAuditEvent,
  recordBootStartAuditEvent,
  recordShutdownAuditEvent,
} from './bootstrap/audit.js';
import { type CoreListeners, prepareListeners } from './bootstrap/listeners.js';
import { acquireDataRootLock, type DataRootLock, dataRootLockPath } from './bootstrap/lock.js';
import { formatBootFailureMessage, runBootPhases } from './bootstrap/phases.js';
import { loadBootPolicyKernel } from './bootstrap/policy.js';
import {
  computeBootReadinessSnapshot,
  computeCurrentReadiness,
  createBootId,
  createShutdownReadinessSnapshot,
  createStartingReadinessSnapshot,
  withScopeAdmissionReadiness,
} from './bootstrap/readiness.js';
import { closeWithDeadline, forceShutdownAtDeadline } from './bootstrap/shutdown.js';
import { checkBootVaultBackend } from './bootstrap/vault.js';
import { type CoreComposition, composeCore } from './composition/compose.js';
import type { LiveFacts } from './composition/core-module.js';
import {
  bootConfigPath,
  type DataRootConfigAuthority,
  legacyMixedServerConfigPath,
} from './config/boot-config.js';
import { hasPersistedS2ConfigHeadsInExistingDbs } from './config/config-operation-implementations.js';
import { resolveDataRoot } from './config/data-root.js';
import type { CoreMode } from './config/mode.js';
import {
  createRuntimeConfigManager,
  loadRuntimeConfig,
  loadStartupBootAndConfig,
  type RuntimeConfigManager,
} from './config/runtime-config.js';
import {
  type BootReleaseIdentity,
  readBootReleaseIdentity,
} from './diagnostics/release-identity.js';
import { FileStorageAdmission } from './files/file-admission.js';
import { assertSupportedNotebookGitVersion } from './knowledge/notebook.js';
import { loadRequestServingApis } from './llm/load-request-apis.js';
import { OperationError } from './operation-error.js';
import { unexpectedUnavailableOperations } from './operation-invocation.js';
import { recordBootPolicySelfCheckDecisions } from './policy/permission-decisions.js';
import { prepareDatabases } from './storage/boot-preparation.js';
import { shutdownCoreStorageClient } from './storage/core-write-entry.js';
import { admitDataRootForBoot } from './storage/db.js';
import { DEFAULT_FILE_RESERVE_BYTES } from './storage/file-reserve.js';
import { shutdownFileWorker } from './storage/file-worker-client.js';
import {
  ensureConfigTemplateSurface,
  ensureLayout,
  ensureUserLayout,
  readDataRootLayoutMarker,
  resolveDataRootPath,
} from './storage/fs-layout.js';
import { shutdownTelemetry, startTelemetry } from './telemetry.js';
import { createVaultUnlockState } from './vault/vault-unlock-state.js';
import { getChannelRefusalShutdownFence } from './workspace/channel-refusal.js';

/** Below the 10 s after which a container runtime kills a process that does not stop. */
const SHUTDOWN_DEADLINE_MS = 9_000;
/** How long a stop lets file work go on that already runs. A longer copy is cut. */
const FILE_WORK_DRAIN_MS = 1_000;
/** Log which module is still starting when one start takes longer than this. */
const MODULE_START_SLOW_LOG_MS = 5_000;

const dataRoot = resolveDataRoot(process.env);
const bootId = createBootId();
const stopping = new AbortController();
const vault = createVaultUnlockState({
  dataRoot,
});
const facts: LiveFacts = {};

let readiness = computeBootReadinessSnapshot({ bootId });
let shutdownCompletion: Promise<void> | undefined;
let freshInitialization = false;
let mode: CoreMode | undefined;
let configAuthority: DataRootConfigAuthority | undefined;
let localUserId: string | undefined;
let bootReleaseIdentity: BootReleaseIdentity | undefined;
let runtimeConfig: RuntimeConfigManager | undefined;
let listeners: CoreListeners | undefined;
let lock: DataRootLock | undefined;
/** The storage worker may serve only after every database is checked and migrated. */
let databasesReady = false;
let deploymentId: string | undefined;
let composition: CoreComposition | undefined;

process.once('exit', () => vault.lock());
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

const boot = await runBootPhases({
  bootId,
  signal: stopping.signal,
  phases: [
    {
      name: 'knowledge-git',
      subsystem: 'storage',
      critical: true,
      run: () => {
        assertSupportedNotebookGitVersion();
        return { status: 'ok' };
      },
    },
    {
      name: 'data-root-admission',
      subsystem: 'storage',
      critical: true,
      run: async () => {
        freshInitialization = await admitDataRootForBoot(dataRoot);
        return { status: 'ok' };
      },
    },
    {
      name: 'config',
      subsystem: 'config',
      critical: true,
      run: async () => {
        bootReleaseIdentity = readBootReleaseIdentity();
        const options = { quarantineMalformedWorkspaceConfig: true, version: 1 };
        // S2 §§4.6/5.4: S2 & mixed roots route through loadBootConfig (refusing mixed roots and
        // never recreating legacy config/server.jsonc); unconverted legacy roots preserve stopped
        // conversion while config.apply / config.bundle-apply fail closed at runtime.
        let hasActiveS2Config = false;
        if (
          !freshInitialization &&
          existsSync(legacyMixedServerConfigPath(dataRoot)) &&
          !existsSync(bootConfigPath(dataRoot))
        ) {
          // Acquire the instance lock before inspecting existing SQLite DBs off-Main so we never
          // touch storage owned by another running Core process (S-1) and refuse mixed fileless S2
          // roots before legacy server.jsonc is parsed or affects templates, listeners, Vault, or mode.
          ensureCanonicalDirectory(dirname(dataRootLockPath(dataRoot)), 0o777, 'retry-creation');
          lock = acquireDataRootLock(dataRoot, { bootId });
          let probeError: unknown;
          try {
            hasActiveS2Config = await hasPersistedS2ConfigHeadsInExistingDbs(
              dataRoot,
              stopping.signal
            );
          } catch (error) {
            probeError = error;
          }
          // Drain and close the temporary Storage Worker BEFORE prepareDatabases opens SQLite on
          // Main; a close failure blocks preparation and leaves the lock owned until process end.
          let closeError: unknown;
          try {
            await shutdownCoreStorageClient(dataRoot, { drain: true });
          } catch (error) {
            closeError = error;
          }
          if (closeError !== undefined) {
            logRedactedErrorCause('boot_config_storage_close_failed', closeError, {});
          }
          if (probeError !== undefined) throw probeError;
          if (closeError !== undefined) throw closeError;
        }
        const startup = loadStartupBootAndConfig({
          dataRoot,
          env: process.env,
          runtimeConfigOptions: options,
          hasActiveS2Config,
        });
        configAuthority = startup.authority;
        mode = startup.mode;
        resolveBetterAuthSecret(process.env, mode);
        let initialSnapshot = startup.initialSnapshot;
        if (startup.authority === 'unconverted-legacy') {
          ensureConfigTemplateSurface(dataRoot, {
            releaseWorkerImage: bootReleaseIdentity.workerImage,
          });
          initialSnapshot = loadRuntimeConfig(dataRoot, options);
        }
        listeners = await prepareListeners(process.env, mode, initialSnapshot.openKitConfig);
        runtimeConfig = createRuntimeConfigManager({
          dataRoot,
          initialSnapshot,
          s2ConfigActive: startup.s2ConfigActive,
          checkListenerTlsChange: listeners.checkTlsChange,
          verifyVaultKeyFile: (path) => vault.verifyKeyFile(path),
          // The modules that hold these facts do not exist yet; each check reads them when it runs.
          get providerCredentialConfigured() {
            return facts.providerCredentialConfigured;
          },
          get readNanoHostResidentTurnLimit() {
            return facts.readNanoHostResidentTurnLimit;
          },
          get readNanoHostSandboxCapacity() {
            return facts.readNanoHostSandboxCapacity;
          },
          get subscriptionAccounts() {
            return facts.subscriptionAccounts;
          },
        });
        for (const { message } of initialSnapshot.diagnostics) console.warn(message);
        return { status: 'ok' };
      },
    },
    {
      name: 'data-root-layout',
      subsystem: 'storage',
      critical: true,
      run: () => {
        if (freshInitialization)
          ensureLayout(dataRoot, {
            releaseWorkerImage: required(bootReleaseIdentity, 'release identity').workerImage,
            seedLegacyConfigTemplates: configAuthority === 'unconverted-legacy',
          });
        // A restored data root can lack the empty directory that holds the lock.
        else ensureCanonicalDirectory(dirname(dataRootLockPath(dataRoot)), 0o777, 'retry-creation');
        return { status: 'ok' };
      },
    },
    {
      name: 'instance-lock',
      subsystem: 'storage',
      critical: true,
      run: () => {
        if (!lock) lock = acquireDataRootLock(dataRoot, { bootId });
        return { status: 'ok' };
      },
    },
    {
      name: 'migrations',
      subsystem: 'storage',
      critical: true,
      run: async () => {
        const { migrationIds } = await prepareDatabases(dataRoot, {
          freshInitialization,
          releaseWorkerImage: required(bootReleaseIdentity, 'release identity').workerImage,
          initializeShippedConfigDefaults: configAuthority !== 'unconverted-legacy',
        });
        databasesReady = true;
        const layout = readDataRootLayoutMarker(dataRoot);
        deploymentId = layout.deploymentId;
        await recordAudit('boot start', () =>
          recordBootStartAuditEvent({
            dataRoot,
            bootId,
            layoutVersion: layout.layoutVersion,
            lockAcquisition: required(lock, 'lock').acquisition,
            migrationIds,
          })
        );
        return { status: 'ok' };
      },
    },
    {
      name: 'policy-kernel',
      subsystem: 'policy',
      critical: true,
      run: async () => {
        await recordBootPolicySelfCheckDecisions({
          bootId,
          coreDb: { dataRoot },
          kernel: loadBootPolicyKernel(),
        });
        return { status: 'ok' };
      },
    },
    {
      name: 'vault',
      subsystem: 'vault',
      critical: false,
      run: () => {
        const { keyFilePath } = config().vault?.encryptedFile ?? {};
        return checkBootVaultBackend({
          ...(keyFilePath ? { keyFilePath } : {}),
          vaultUnlockState: vault,
        });
      },
    },
    {
      name: 'local-identity',
      subsystem: 'config',
      critical: true,
      run: async () => {
        if (mode !== 'local') return { status: 'ok' };
        localUserId = await ensureLocalUserOffMain(dataRoot, { freshInitialization });
        ensureUserLayout(dataRoot, localUserId);
        return { status: 'ok' };
      },
    },
    {
      name: 'recovery',
      subsystem: 'scheduler',
      critical: true,
      run: async () => {
        composition = compose();
        for (const module of composition.modules) await module.recover?.();
        return { status: 'ok' };
      },
    },
  ],
});
if (shutdownCompletion) await shutdownCompletion;
readiness = boot.readiness;
if (databasesReady)
  await recordAudit('boot', () =>
    recordBootAuditEvent({
      dataRoot,
      result: { ...boot, readiness: withScopeAdmissionReadiness(boot.readiness, dataRoot) },
    })
  );
if (!readiness.acceptingProductWork) {
  // The storage worker and the lock end with the process.
  console.error(formatBootFailureMessage(boot));
  process.exit(1);
}

await serve(required(composition, 'composition'), required(listeners, 'listeners'));

function config() {
  return required(runtimeConfig, 'configuration').current().openKitConfig;
}

function fileReserveBytes(): number {
  return config().server?.fileReserveBytes ?? DEFAULT_FILE_RESERVE_BYTES;
}

/** Creates the owner modules over the process services. */
function compose(): CoreComposition {
  const identity = required(bootReleaseIdentity, 'release identity');
  const composed = composeCore(
    {
      dataRoot,
      deploymentId: required(deploymentId, 'deployment identity'),
      mode: required(mode, 'mode'),
      bootId,
      releaseIdentity: identity.build,
      releaseWorkerImage: identity.workerImage,
      runtimeConfig: required(runtimeConfig, 'configuration'),
      vault,
      fileAdmission: new FileStorageAdmission(dataRoot, () => BigInt(fileReserveBytes())),
      readiness: () =>
        computeCurrentReadiness({
          snapshot: readiness,
          vaultHealth: vault.backend().health().state,
          llmGatewayAvailable: facts.modelsAvailable?.() ?? false,
          llmGatewayUnavailableMessage: facts.modelsUnavailableReason?.(),
          waitingTurnResults: facts.waitingTurnResults?.(),
          dataRoot,
          nanoHostListenerCertificateNotAfter: listeners?.nanoHostCertificateNotAfter() ?? null,
        }),
      listenerPosture: () => required(listeners, 'listeners').snapshot(),
      renewListenerTls: () => required(listeners, 'listeners').renewTls(),
      shutdown: stopping.signal,
    },
    facts
  );
  const unexpectedUnavailable = unexpectedUnavailableOperations(composed.unavailable);
  if (unexpectedUnavailable.length > 0)
    console.warn(
      `${unexpectedUnavailable.length} operations have no owner and answer 503: ${unexpectedUnavailable.join(', ')}.`
    );
  return composed;
}

/** Opens the listeners over the composed modules, then starts their background work. */
async function serve(core: CoreComposition, server: CoreListeners): Promise<void> {
  /** A damaged Workspace of one person keeps neither Core from starting nor that person from the others. */
  const preparePersonalWorkspace = async (userId: string) => {
    try {
      await core.services.admission.readers.personalWorkspace?.(userId);
    } catch (error) {
      if (!(error instanceof OperationError) || error.code !== 'recovery_required') throw error;
      logRedactedErrorCause('personal_workspace_damaged', error, { userId });
    }
  };
  if (localUserId) await preparePersonalWorkspace(localUserId);
  const serverMode = core.services.mode === 'server';
  if (serverMode) {
    const issued = await ensureServerBootstrapTokenForStartup({ dataRoot });
    if (issued) writeServerBootstrapTokenEmission(dataRoot, issued);
    if (!config().server?.publicBaseUrl && !config().server?.cors?.origins?.length) {
      const posture = issued
        ? null
        : await readAuthSecurityPostureOffMain(dataRoot, { serverMode: true });
      if (
        issued ||
        (posture &&
          posture.activeUserCount === 0 &&
          (posture.bootstrapState === 'pending' || posture.bootstrapState === 'expired'))
      ) {
        console.warn(
          'No initial browser origin is configured for server mode before administrator bootstrap. Stop NanoCore and run: openkit-operator bootstrap set-browser-origin --data-root <DATA_ROOT> --origin <exact-origin>'
        );
      }
    }
  }
  const betterAuth = serverMode
    ? createBetterAuth(
        { dataRoot },
        {
          mode: 'server',
          openKitConfig: config(),
          currentOpenKitConfig: config,
          onActiveUserSession: preparePersonalWorkspace,
        }
      )
    : undefined;
  await loadRequestServingApis();
  const app = createApp({ composition: core, localUserId, betterAuth });
  startTelemetry({
    bootId,
    logDirectory: resolveDataRootPath(dataRoot, 'server', 'logs'),
    readReserveBytes: fileReserveBytes,
    serviceVersion:
      bootReleaseIdentity?.build.releaseTag ?? bootReleaseIdentity?.build.sourceCommit ?? undefined,
    deploymentEnvironment: core.services.mode,
  });
  const bootReadiness = readiness;
  if (!stopping.signal.aborted) readiness = createStartingReadinessSnapshot(bootReadiness);
  if (shutdownCompletion) await shutdownCompletion;
  await server.open(app);
  try {
    for (const module of core.modules) {
      if (stopping.signal.aborted) return;
      if (!module.start) continue;
      const slowStartLog = setTimeout(() => {
        console.warn(`NanoCore module ${module.owner} is still starting.`);
      }, MODULE_START_SLOW_LOG_MS);
      slowStartLog.unref();
      try {
        await module.start();
      } finally {
        clearTimeout(slowStartLog);
      }
    }
    if (!stopping.signal.aborted) readiness = bootReadiness;
  } catch (error) {
    // A stop can arrive while the modules start. Then the stop ends their work and the process.
    if (!stopping.signal.aborted) throw error;
  }
}

/**
 * Ends the process in order: no new work, no new connections, background work, open connections,
 * the last Audit record, the databases, the lock. The deadline ends it in any case.
 */
function shutdown(signal: NodeJS.Signals): void {
  if (shutdownCompletion) return;
  console.log(`Received ${signal}; shutting down NanoCore.`);
  readiness = createShutdownReadinessSnapshot(readiness);
  const completed: string[] = [];
  let failed = false;
  const step = async (name: string, run: () => unknown): Promise<void> => {
    try {
      await run();
      completed.push(name);
    } catch (error) {
      failed = true;
      console.error(`Shutdown step ${name} failed.`, error);
    }
  };
  stopping.abort();
  shutdownCompletion = closeWithDeadline({
    deadlineMs: SHUTDOWN_DEADLINE_MS,
    close: (done) => {
      void (async () => {
        const closed: (Promise<void> | undefined)[] = [];
        const close = (listener: Promise<void> | undefined): void => {
          closed.push(listener);
          // The result is awaited below; until then a rejection has no other handler.
          listener?.catch(() => undefined);
        };
        close(listeners?.closeApp());
        // S2 R1 verdict: fence new workspace updates, drain admitted ones, and keep any unrecorded
        // live-only Channel refusal observable across shutdown.
        await step('channel-refusal.fence', async () => {
          const drained = await getChannelRefusalShutdownFence(dataRoot).fenceAndDrainForShutdown();
          if (drained.liveOnlyRefusals.length > 0) {
            console.warn(
              `Unrecorded live-only Channel refusals held on shutdown: ${drained.liveOnlyRefusals.join(', ')}`
            );
          }
        });
        for (const module of [...(composition?.modules ?? [])].reverse()) {
          // Execution stopped before this. Until then a Host delivers what a finished Worker said.
          if (module.owner === 'Hosts') close(listeners?.closeNanoHost());
          await step(`${module.owner}.stop`, () => module.stop?.());
        }
        listeners?.disconnect();
        await step('listeners.close', () => Promise.all(closed));
        await step('telemetry.stop', shutdownTelemetry);
        vault.lock();
        completed.push('vault.lock');
        // Modules of every kind use this worker, so it ends after all of them.
        await step('files.close', () => shutdownFileWorker(FILE_WORK_DRAIN_MS));
        if (databasesReady)
          await recordAudit('shutdown', () =>
            recordShutdownAuditEvent({
              dataRoot,
              bootId,
              reason: signal,
              stepsCompleted: failed ? [...completed, 'shutdown.failed'] : completed,
              deadlineForcedExit: false,
            })
          );
        await step('storage.close', () => shutdownCoreStorageClient(dataRoot, { drain: true }));
        // After a failed step only the end of the process may release the data root.
        if (!failed) lock?.release();
        done();
      })();
    },
    onClosed: () => process.exit(failed ? 1 : 0),
    onDeadline: () => forceShutdownAtDeadline(signal, completed.length),
  });
}

/** Records a process Audit event. The process continues without it, and says so. */
async function recordAudit(name: string, record: () => Promise<void>): Promise<void> {
  try {
    await record();
  } catch (error) {
    console.warn(
      `The ${name} audit event was not recorded: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`The boot phases left no ${name}.`);
  return value;
}
