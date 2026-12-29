import type {
  ReleaseBuildIdentity,
  RuntimeConfigStatus,
  SecurityPostureArea,
  SecurityPostureFinding,
  SecurityPostureFindingCode,
  SecurityPostureResponse,
} from '@openkit/app-api-schemas';
import { logRedactedErrorCause } from '@openkit/protocol/operator-cause-log';
import { readLastServerAuditTimestampOffMain } from '../audit-events.js';
import {
  type AuthSecurityPostureSummary,
  type NanoHostTokenPostureSummary,
  readAuthSecurityPostureOffMain,
  summarizeNanoHostTokensPosture,
} from '../auth/identity-storage.js';
import { isLoopbackHost } from '../auth/loopback-host.js';
import type { CoreListenerEndpointSnapshot, CoreListenerSnapshot } from '../bootstrap/listeners.js';
import type { BootDriftReport, BootLaunchView } from '../config/boot-config.js';
import type { CoreMode } from '../config/mode.js';
import type { OpenKitConfig } from '../config/openkit-config.js';
import { listNanoHostTransportTokensOffMain } from '../hosts/nanohost-transport-native.js';
import {
  fileWorkerInspectBootDrift,
  fileWorkerInspectDataRootBackupPosture,
  fileWorkerInspectWorkspaceBackupPosture,
} from '../storage/file-worker-client.js';
import { activeWorkspaceTargets } from '../storage/workspace-target.js';
import {
  inspectLegacyToolGrantDestinationsOffMain,
  inspectVaultKeyFilePostureOffMain,
  type VaultKeyFilePostureObservation,
  type VaultToolGrantDestinationPostureObservation,
} from '../vault/vault-posture.js';
import type { VaultUnlockState } from '../vault/vault-unlock-state.js';
import type { DataRootBackupPostureSummary } from '../workspace/data-root-backup.js';
import type { WorkspaceBackupPostureSummary } from '../workspace/workspace-backup-shelf.js';

const DAY_MS = 86_400_000;
const CERT_WARNING_WINDOW_MS = 14 * DAY_MS;
const DATA_ROOT_BACKUP_STALE_MS = 7 * DAY_MS;
const WORKSPACE_BACKUP_STALE_MS = 36 * 3_600_000;

/** Server Audit action recorded once per UTC day by the posture check. */
export const SECURITY_POSTURE_AUDIT_ACTION = 'diagnostics.security-posture';

const FINDING_TEXT: Record<SecurityPostureFindingCode, string> = {
  listener_app_certificate_expired:
    'The App listener TLS certificate has expired. Renew the certificate and reload the configuration.',
  listener_app_certificate_expiring:
    'The App listener TLS certificate expires within 14 days. Renew the certificate and reload the configuration.',
  listener_nanohost_certificate_expired:
    'The NanoHost listener TLS certificate has expired. Renew the certificate and reload the configuration.',
  listener_nanohost_certificate_expiring:
    'The NanoHost listener TLS certificate expires within 14 days. Renew the certificate and reload the configuration.',
  listener_certificate_unknown:
    'Core could not read when the certificate of a listener expires. Check the certificate files and reload the configuration.',
  listener_server_plaintext_public_url:
    'Server mode is listening on loopback HTTP without an HTTPS publicBaseUrl. Terminate TLS at a reverse proxy and set server.publicBaseUrl to the HTTPS origin.',
  listener_insecure_cors_origin:
    'server.cors.origins includes at least one non-loopback HTTP origin. Use HTTPS origins for remote browser access.',
  listener_restart_pending:
    'Changes to a listener or its TLS settings wait for a restart of Core. Restart Core to apply them.',
  signup_open:
    'Open self-sign-up is enabled. Anyone who can reach this server can register a new account. Turn off auth.signup.enabled unless this is intended.',
  bootstrap_incomplete:
    'Server bootstrap is not complete. Consume the bootstrap credential before granting user access.',
  signup_state_unknown:
    'Core could not read account sign-up and bootstrap state from storage. Check the Core log and read this report again.',
  token_long_lived_admin:
    'At least one usable server-admin token has a lifetime longer than 90 days. Rotate it to a shorter expiry before granting broad access.',
  token_long_lived:
    'At least one usable access token has a lifetime longer than 90 days. Review it and rotate it to a shorter expiry.',
  token_nanohost_long_lived:
    'At least one usable NanoHost transport token has a lifetime longer than 90 days. Rotate it to a shorter expiry.',
  token_nanohost_expiring_soon:
    'At least one usable NanoHost transport token expires within 14 days. Rotate it before Host connections fail.',
  token_state_unknown:
    'Core could not read credential lifetime records from storage. Check the Core log and read this report again.',
  vault_key_file_unsafe:
    'The configured Vault key file fails the owner-only 0600 external-file check. Fix its permissions, ownership, or location outside the Data Root.',
  vault_mode_unknown:
    'Core could not verify Vault file permissions. Check the Core log and read this report again.',
  vault_tool_grant_destination_missing:
    'At least one active tool-server Vault grant has no approved destination origin and will be refused at use time. Re-approve each affected grant for its current tool-server endpoint.',
  backup_data_root_missing:
    'No deployment data-root backup was found in the backup folder of this server. Create and verify a backup before granting access or making major changes.',
  backup_data_root_stale:
    'The newest deployment data-root backup in the backup folder of this server is older than 7 days. Create and verify a fresh deployment backup.',
  backup_data_root_unreadable:
    'At least one deployment data-root backup in the backup folder of this server could not be read or admitted by this Core release. Inspect the backup folder and verify a fresh backup.',
  backup_workspace_missing:
    'At least one active Workspace has no readable backup. Review Workspace backup events with audit.server-list and create one with workspace.backup-capture before granting access.',
  backup_workspace_stale:
    'At least one active Workspace has no backup newer than 36 hours. Review Workspace backup events with audit.server-list to check why the daily backup did not run, and create one with workspace.backup-capture.',
  backup_workspace_unreadable:
    'At least one stored Workspace backup could not be read or admitted by this Core release. Review Workspace backup events with audit.server-list and create a new backup of that Workspace with workspace.backup-capture.',
  backup_state_unknown:
    'Core could not inspect backup age. Check the Core log and read this report again.',
  version_unidentified_build:
    'Core is running without a release identity file. Deploy a tagged release before granting access.',
  version_non_release_build:
    'Core is running an untagged source build rather than a tagged release. Deploy a tagged release before granting access.',
  version_config_restart_pending:
    'Saved configuration changes wait for a restart of Core. Restart Core to apply them.',
  version_config_reload_failed:
    'The last configuration reload failed and Core is still serving an earlier snapshot. Correct the configuration and reload it.',
};

const AREA_ORDER: readonly SecurityPostureArea[] = [
  'listener',
  'signup',
  'token-lifetime',
  'vault-file-mode',
  'backup-age',
  'version',
];

const UNSAFE_KEY_FILE_STATES = new Set([
  'invalid-mode',
  'wrong-owner',
  'inside-data-root',
  'symlink',
  'not-regular-file',
  'missing',
]);

const isListenerRestartPath = (path: string) =>
  path === 'server.bind' ||
  path.startsWith('server.bind.') ||
  path === 'server.tlsMaterial' ||
  path === 'nanohost.bind' ||
  path === 'nanohost.rendezvousUrl' ||
  path.startsWith('nanohost.transport');

/** Inputs collected from module owners for deterministic security-posture evaluation. */
export interface SecurityPostureEvaluationInput {
  readonly now: Date;
  readonly mode: CoreMode;
  readonly openKitConfig: OpenKitConfig;
  readonly releaseIdentity: ReleaseBuildIdentity;
  readonly runtimeConfigStatus: RuntimeConfigStatus;
  readonly bootDrift?: BootDriftReport | null | undefined;
  readonly appUpdateConfigured: boolean;
  readonly listener: CoreListenerSnapshot;
  readonly auth: AuthSecurityPostureSummary | null;
  readonly nanoHostTokens: NanoHostTokenPostureSummary | null;
  readonly vaultHealth: 'available' | 'locked' | 'unavailable';
  readonly vaultKeyFile: VaultKeyFilePostureObservation | null;
  readonly vaultLegacyToolGrants?: VaultToolGrantDestinationPostureObservation | null | undefined;
  readonly dataRootBackups: DataRootBackupPostureSummary | null;
  readonly workspaceBackups: readonly WorkspaceBackupPostureSummary[] | null;
  readonly lastDailyReportAt: string | null;
  readonly nodeVersion?: string | undefined;
}

function projectEndpoint(
  endpoint: CoreListenerEndpointSnapshot,
  nowMs: number
): SecurityPostureResponse['listener']['app'] {
  let certificateState: SecurityPostureResponse['listener']['app']['certificateState'] =
    'not-applicable';
  if (endpoint.tlsEnabled) {
    const expiry = endpoint.certificateNotAfter
      ? Date.parse(endpoint.certificateNotAfter)
      : Number.NaN;
    certificateState = !Number.isFinite(expiry)
      ? 'unknown'
      : expiry <= nowMs
        ? 'expired'
        : expiry - nowMs <= CERT_WARNING_WINDOW_MS
          ? 'warning'
          : 'valid';
  }
  return {
    bindHost: endpoint.bindHost,
    bindScope: endpoint.loopback ? 'loopback' : 'network',
    port: endpoint.port,
    tlsEnabled: endpoint.tlsEnabled,
    certificateNotAfter: endpoint.tlsEnabled ? endpoint.certificateNotAfter : null,
    certificateState,
  };
}

function countNonLoopbackHttpCorsOrigins(origins: readonly string[] | undefined): number {
  let count = 0;
  for (const origin of origins ?? []) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) count += 1;
    } catch {
      // Schema-validated config only holds HTTP/HTTPS origins.
    }
  }
  return count;
}

function lastReloadFailed(status: RuntimeConfigStatus): boolean {
  if (status.lastReload?.status === 'failed' || status.lastReload?.status === 'rejected') {
    return true;
  }
  if (!status.lastFailedReload) return false;
  if (!status.lastReload) return true;
  const failedAt = Date.parse(status.lastFailedReload.at);
  const lastAt = Date.parse(status.lastReload.at);
  return !Number.isFinite(failedAt) || !Number.isFinite(lastAt) || failedAt >= lastAt;
}

const EMPTY_WORKSPACE_BACKUPS: SecurityPostureResponse['backupAge']['workspaces'] = {
  state: 'unknown',
  activeWorkspaceCount: null,
  missingBackupWorkspaceCount: null,
  staleWorkspaceCount: null,
  unreadableNewerBackupCount: null,
  oldestLatestBackupAt: null,
  oldestLatestBackupAgeSeconds: null,
};

function evaluateDataRootBackup(
  summary: DataRootBackupPostureSummary | null,
  nowMs: number,
  addFinding: (
    code: SecurityPostureFindingCode,
    area: SecurityPostureArea,
    severity: SecurityPostureFinding['severity']
  ) => void
): SecurityPostureResponse['backupAge']['dataRoot'] {
  if (!summary) {
    addFinding('backup_state_unknown', 'backup-age', 'unknown');
    return { state: 'unknown', latestBackupAt: null, ageSeconds: null, unreadableNewerCount: null };
  }
  const { latestBackupAt, unreadableNewerCount } = summary;
  if (unreadableNewerCount > 0) addFinding('backup_data_root_unreadable', 'backup-age', 'warning');
  if (latestBackupAt === null) {
    addFinding('backup_data_root_missing', 'backup-age', 'warning');
    return { state: 'none', latestBackupAt: null, ageSeconds: null, unreadableNewerCount };
  }
  const ageMs = nowMs - Date.parse(latestBackupAt);
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    addFinding('backup_state_unknown', 'backup-age', 'unknown');
    return { state: 'unknown', latestBackupAt, ageSeconds: null, unreadableNewerCount };
  }
  const stale = ageMs > DATA_ROOT_BACKUP_STALE_MS;
  if (stale) addFinding('backup_data_root_stale', 'backup-age', 'warning');
  return {
    state: stale ? 'stale' : 'ok',
    latestBackupAt,
    ageSeconds: Math.floor(ageMs / 1000),
    unreadableNewerCount,
  };
}

function evaluateWorkspaceBackups(
  summaries: readonly WorkspaceBackupPostureSummary[] | null,
  nowMs: number,
  addFinding: (
    code: SecurityPostureFindingCode,
    area: SecurityPostureArea,
    severity: SecurityPostureFinding['severity']
  ) => void
): SecurityPostureResponse['backupAge']['workspaces'] {
  if (!summaries) {
    addFinding('backup_state_unknown', 'backup-age', 'unknown');
    return EMPTY_WORKSPACE_BACKUPS;
  }
  if (summaries.length === 0) {
    return {
      ...EMPTY_WORKSPACE_BACKUPS,
      state: 'no-active-workspaces',
      activeWorkspaceCount: 0,
      missingBackupWorkspaceCount: 0,
      staleWorkspaceCount: 0,
      unreadableNewerBackupCount: 0,
    };
  }
  let missingCount = 0;
  let staleCount = 0;
  let unreadableNewerBackupCount = 0;
  let invalidTimestamp = false;
  let oldestLatestAt: string | null = null;
  let oldestAgeMs = -1;
  for (const summary of summaries) {
    unreadableNewerBackupCount += summary.unreadableNewerCount;
    if (summary.latestBackupAt === null) {
      missingCount += 1;
      continue;
    }
    const ageMs = nowMs - Date.parse(summary.latestBackupAt);
    if (!Number.isFinite(ageMs) || ageMs < 0) {
      invalidTimestamp = true;
      continue;
    }
    if (ageMs > oldestAgeMs) {
      oldestAgeMs = ageMs;
      oldestLatestAt = summary.latestBackupAt;
    }
    if (ageMs > WORKSPACE_BACKUP_STALE_MS) staleCount += 1;
  }
  if (invalidTimestamp) addFinding('backup_state_unknown', 'backup-age', 'unknown');
  if (missingCount > 0) addFinding('backup_workspace_missing', 'backup-age', 'warning');
  if (staleCount > 0) addFinding('backup_workspace_stale', 'backup-age', 'warning');
  if (unreadableNewerBackupCount > 0)
    addFinding('backup_workspace_unreadable', 'backup-age', 'warning');
  return {
    state: invalidTimestamp
      ? 'unknown'
      : missingCount > 0
        ? 'missing'
        : staleCount > 0
          ? 'stale'
          : 'ok',
    activeWorkspaceCount: summaries.length,
    missingBackupWorkspaceCount: missingCount,
    staleWorkspaceCount: staleCount,
    unreadableNewerBackupCount,
    oldestLatestBackupAt: oldestLatestAt,
    oldestLatestBackupAgeSeconds: oldestAgeMs >= 0 ? Math.floor(oldestAgeMs / 1000) : null,
  };
}

/** Pure deterministic evaluator for `diagnostics.security-posture` and daily Server Audit checks. */
export function evaluateSecurityPosture(
  input: SecurityPostureEvaluationInput
): SecurityPostureResponse {
  const nowMs = input.now.getTime();
  const findings: SecurityPostureFinding[] = [];
  const seenCodes = new Set<SecurityPostureFindingCode>();
  const addFinding = (
    code: SecurityPostureFindingCode,
    area: SecurityPostureArea,
    severity: SecurityPostureFinding['severity']
  ) => {
    if (seenCodes.has(code)) return;
    seenCodes.add(code);
    findings.push({ code, area, severity, summary: FINDING_TEXT[code] });
  };
  const checkCert = (
    state: SecurityPostureResponse['listener']['app']['certificateState'],
    expiredCode: SecurityPostureFindingCode,
    expiringCode: SecurityPostureFindingCode
  ) => {
    if (state === 'expired') addFinding(expiredCode, 'listener', 'action-required');
    else if (state === 'warning') addFinding(expiringCode, 'listener', 'warning');
    else if (state === 'unknown') addFinding('listener_certificate_unknown', 'listener', 'unknown');
  };

  // 1. Listener
  const appEndpoint = projectEndpoint(input.listener.app, nowMs);
  const nanoHostEndpoint = input.listener.nanoHost
    ? projectEndpoint(input.listener.nanoHost, nowMs)
    : null;
  checkCert(
    appEndpoint.certificateState,
    'listener_app_certificate_expired',
    'listener_app_certificate_expiring'
  );
  if (nanoHostEndpoint) {
    checkCert(
      nanoHostEndpoint.certificateState,
      'listener_nanohost_certificate_expired',
      'listener_nanohost_certificate_expiring'
    );
  }
  const rawPublicUrl = input.openKitConfig.server?.publicBaseUrl;
  const publicBaseUrlScheme: SecurityPostureResponse['listener']['publicBaseUrlScheme'] =
    !rawPublicUrl ? 'unset' : rawPublicUrl.startsWith('https://') ? 'https' : 'http';
  if (input.mode === 'server' && !appEndpoint.tlsEnabled && publicBaseUrlScheme !== 'https') {
    addFinding('listener_server_plaintext_public_url', 'listener', 'warning');
  }
  const nonLoopbackHttpCorsOriginCount = countNonLoopbackHttpCorsOrigins(
    input.openKitConfig.server?.cors?.origins
  );
  if (nonLoopbackHttpCorsOriginCount > 0) {
    addFinding('listener_insecure_cors_origin', 'listener', 'warning');
  }
  const bootObservationUnknown =
    input.bootDrift === null || input.bootDrift?.unreadableOnDisk === true;
  const bootDriftPaths =
    input.bootDrift && !input.bootDrift.unreadableOnDisk ? input.bootDrift.changedFields : [];
  const restartPaths = new Set<string>([
    ...input.runtimeConfigStatus.pendingRestart.map(({ path }) => path),
    ...bootDriftPaths,
  ]);
  const listenerRestartPending = [...restartPaths].some((path) => isListenerRestartPath(path));
  if (listenerRestartPending) addFinding('listener_restart_pending', 'listener', 'warning');

  // 2. Sign-up
  const selfSignUpEnabled = input.openKitConfig.auth?.signup?.enabled === true;
  if (input.mode === 'server' && selfSignUpEnabled) addFinding('signup_open', 'signup', 'warning');
  const bootstrapState = input.auth?.bootstrapState ?? 'unknown';
  if (!input.auth) {
    addFinding('signup_state_unknown', 'signup', 'unknown');
  } else if (
    input.mode === 'server' &&
    bootstrapState !== 'complete' &&
    bootstrapState !== 'not-applicable'
  ) {
    addFinding('bootstrap_incomplete', 'signup', 'warning');
  }

  // 3. Token lifetime (Rule A: no access-token expiring-soon finding; Rule H: total lifetime only)
  const nanoHostConfigured = input.openKitConfig.nanohost !== undefined;
  const accessTokens = input.auth?.accessTokens ?? null;
  if (!accessTokens) {
    addFinding('token_state_unknown', 'token-lifetime', 'unknown');
  } else {
    if (accessTokens.longLivedAdminCount > 0)
      addFinding('token_long_lived_admin', 'token-lifetime', 'warning');
    if (accessTokens.longLivedCount > accessTokens.longLivedAdminCount)
      addFinding('token_long_lived', 'token-lifetime', 'warning');
  }
  const nanoHostTokens = nanoHostConfigured
    ? input.nanoHostTokens
      ? { configured: true, ...input.nanoHostTokens }
      : null
    : {
        configured: false,
        usableCount: 0,
        longLivedCount: 0,
        expiringSoonCount: 0,
        longestLifetimeDays: null,
      };
  if (nanoHostConfigured && !nanoHostTokens) {
    addFinding('token_state_unknown', 'token-lifetime', 'unknown');
  } else if (nanoHostTokens) {
    if (nanoHostTokens.longLivedCount > 0)
      addFinding('token_nanohost_long_lived', 'token-lifetime', 'warning');
    if (nanoHostTokens.expiringSoonCount > 0)
      addFinding('token_nanohost_expiring_soon', 'token-lifetime', 'warning');
  }

  // 4. Vault file mode (Rules B & C: vaultHealth and keyFileConfigured are facts, not findings)
  const keyFileConfigured = Boolean(input.openKitConfig.vault?.encryptedFile?.keyFilePath);
  const keyFile = input.vaultKeyFile ?? {
    state: keyFileConfigured ? 'unreadable' : 'not-configured',
    observedMode: null,
  };
  if (!input.vaultKeyFile) {
    addFinding('vault_mode_unknown', 'vault-file-mode', 'unknown');
  } else if (UNSAFE_KEY_FILE_STATES.has(input.vaultKeyFile.state)) {
    addFinding('vault_key_file_unsafe', 'vault-file-mode', 'action-required');
  } else if (
    input.vaultKeyFile.state === 'unreadable' ||
    input.vaultKeyFile.state === 'unsupported-platform'
  ) {
    addFinding('vault_mode_unknown', 'vault-file-mode', 'unknown');
  }
  if (input.vaultLegacyToolGrants) {
    if (input.vaultLegacyToolGrants.state === 'unknown') {
      addFinding('vault_mode_unknown', 'vault-file-mode', 'unknown');
    } else if (input.vaultLegacyToolGrants.missingDestinationCount > 0) {
      addFinding('vault_tool_grant_destination_missing', 'vault-file-mode', 'action-required');
    }
  }

  // 5. Backup age
  const dataRootBackup = evaluateDataRootBackup(input.dataRootBackups, nowMs, addFinding);
  const workspacesBackup = evaluateWorkspaceBackups(input.workspaceBackups, nowMs, addFinding);

  // 6. Version (Rules C & D: agentWorkPaused is a fact; listener restart suppresses duplicate restart finding)
  const buildKind: SecurityPostureResponse['version']['buildKind'] =
    input.releaseIdentity.sourceCommit === null
      ? 'unknown'
      : input.releaseIdentity.releaseTag !== null
        ? 'release'
        : 'source';
  if (input.mode === 'server') {
    if (buildKind === 'unknown') addFinding('version_unidentified_build', 'version', 'warning');
    else if (buildKind === 'source') addFinding('version_non_release_build', 'version', 'warning');
  }
  if (restartPaths.size > 0 && !listenerRestartPending) {
    addFinding('version_config_restart_pending', 'version', 'warning');
  }
  const reloadFailed = lastReloadFailed(input.runtimeConfigStatus);
  if (reloadFailed) addFinding('version_config_reload_failed', 'version', 'warning');

  const unknownAreas = AREA_ORDER.filter(
    (area) =>
      findings.some((finding) => finding.area === area && finding.severity === 'unknown') ||
      (bootObservationUnknown && area === 'listener')
  );
  const hasAttention = findings.some(
    (finding) => finding.severity === 'action-required' || finding.severity === 'warning'
  );
  const overall: SecurityPostureResponse['overall'] = hasAttention
    ? 'attention'
    : unknownAreas.length > 0
      ? 'unknown'
      : 'ok';

  return {
    service: 'nanocore',
    observedAt: input.now.toISOString(),
    overall,
    unknownAreas,
    lastDailyReportAt: input.lastDailyReportAt,
    listener: {
      mode: input.mode,
      app: appEndpoint,
      nanoHost: nanoHostEndpoint,
      publicBaseUrlScheme,
      nonLoopbackHttpCorsOriginCount,
      trustedProxyHops: input.openKitConfig.auth?.trustedProxyHops ?? 0,
      restartPending: listenerRestartPending,
    },
    signup: {
      selfSignUpEnabled,
      bootstrapState,
      bootstrapExpiresAt: input.auth?.bootstrapExpiresAt ?? null,
      pendingRegistrationInviteCount: input.auth?.pendingRegistrationInviteCount ?? null,
      activeUserCount: input.auth?.activeUserCount ?? null,
    },
    tokenLifetime: {
      accessTokens,
      nanoHostTokens,
      activeSessionCount: input.auth?.activeSessionCount ?? null,
    },
    vaultFileMode: { vaultHealth: input.vaultHealth, keyFileConfigured, keyFile },
    backupAge: { dataRoot: dataRootBackup, workspaces: workspacesBackup },
    version: {
      releaseTag: input.releaseIdentity.releaseTag,
      sourceCommit: input.releaseIdentity.sourceCommit,
      buildKind,
      nodeVersion: input.nodeVersion ?? process.version,
      appUpdateConfigured: input.appUpdateConfigured,
      pendingRestartCount: restartPaths.size,
      lastConfigReloadFailed: reloadFailed,
      agentWorkPaused: input.openKitConfig.security?.pauseAgentWork === true,
    },
    findings,
  };
}

/** Formats the redacted daily Server Audit summary, always naming unknown areas (Rule E). */
export function formatDailySecurityPostureAuditSummary(
  dateUtc: string,
  report: SecurityPostureResponse
): string {
  if (report.overall === 'ok' && report.findings.length === 0 && report.unknownAreas.length === 0) {
    return `Daily configuration posture report (${dateUtc}): ok (0 findings).`;
  }
  const codes = report.findings.map((finding) => finding.code).join(', ');
  const unknownSuffix =
    report.unknownAreas.length > 0 ? `; unknown areas: ${report.unknownAreas.join(', ')}` : '';
  if (report.findings.length === 0) {
    return `Daily configuration posture report (${dateUtc}): ${report.overall} (0 findings${unknownSuffix}).`;
  }
  return `Daily configuration posture report (${dateUtc}): ${report.overall} (${report.findings.length} findings: ${codes}${unknownSuffix}).`;
}

/** Live module owners queried through their public entries to assemble one posture snapshot. */
export interface SecurityPostureObservationPorts {
  readonly dataRoot: string;
  readonly deploymentId: string;
  readonly mode: CoreMode;
  readonly releaseIdentity: ReleaseBuildIdentity;
  readonly openKitConfig: () => OpenKitConfig;
  readonly runtimeConfigStatus: () => RuntimeConfigStatus;
  readonly bootLaunchView?: (() => BootLaunchView | null) | undefined;
  readonly appUpdateConfigured: () => boolean;
  readonly listenerPosture: () => CoreListenerSnapshot;
  readonly vault: Pick<VaultUnlockState, 'backend'>;
}

/** Collects live redacted security-posture facts off-Main from each module owner. */
export async function observeSecurityPosture(
  ports: SecurityPostureObservationPorts,
  options: { readonly now?: Date | undefined; readonly signal?: AbortSignal | undefined } = {}
): Promise<SecurityPostureResponse> {
  const now = options.now ?? new Date();
  const { signal } = options;
  const config = ports.openKitConfig();
  const observe = <T>(tag: string, work: Promise<T>): Promise<T | null> =>
    work.catch((error) => {
      if (!signal?.aborted) logRedactedErrorCause(tag, error);
      return null;
    });
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason ?? new Error('Security posture observation aborted.');
  };

  const capturedBootLaunchView = ports.bootLaunchView?.() ?? null;
  const [
    auth,
    nanoHostTokens,
    vaultKeyFile,
    vaultLegacyToolGrants,
    workspaceIds,
    lastDailyReportAt,
    bootDrift,
  ] = await Promise.all([
    observe(
      'security_posture_auth_read_failed',
      readAuthSecurityPostureOffMain(ports.dataRoot, {
        serverMode: ports.mode === 'server',
        now,
        signal,
      })
    ),
    config.nanohost
      ? observe(
          'security_posture_nanohost_tokens_read_failed',
          listNanoHostTransportTokensOffMain(ports.dataRoot, { signal }).then((tokens) =>
            summarizeNanoHostTokensPosture(tokens, now)
          )
        )
      : Promise.resolve(null),
    observe(
      'security_posture_vault_modes_read_failed',
      inspectVaultKeyFilePostureOffMain({
        dataRoot: ports.dataRoot,
        keyFilePath: config.vault?.encryptedFile?.keyFilePath ?? null,
        signal,
      })
    ),
    observe(
      'security_posture_vault_tool_grants_read_failed',
      inspectLegacyToolGrantDestinationsOffMain(ports.dataRoot)
    ),
    observe(
      'security_posture_active_workspaces_read_failed',
      activeWorkspaceTargets(ports.dataRoot).then((targets) =>
        targets.map(({ dbKey }) => dbKey.slice('workspace:'.length))
      )
    ),
    observe(
      'security_posture_last_audit_read_failed',
      readLastServerAuditTimestampOffMain(ports.dataRoot, SECURITY_POSTURE_AUDIT_ACTION, {
        signal,
      })
    ),
    capturedBootLaunchView
      ? observe(
          'security_posture_boot_drift_inspect_failed',
          fileWorkerInspectBootDrift(
            { dataRoot: ports.dataRoot, captured: capturedBootLaunchView },
            signal
          )
        )
      : Promise.resolve(null),
  ]);
  throwIfAborted();
  if (bootDrift?.unreadableOnDisk && !signal?.aborted) {
    logRedactedErrorCause(
      'security_posture_boot_drift_unreadable',
      new Error('Boot configuration on disk could not be read or validated during observation.')
    );
  }

  const dataRootBackups = await observe(
    'security_posture_data_root_backup_inspect_failed',
    fileWorkerInspectDataRootBackupPosture(
      { dataRoot: ports.dataRoot, deploymentId: ports.deploymentId },
      signal
    )
  );
  throwIfAborted();

  let workspaceBackups: WorkspaceBackupPostureSummary[] | null = null;
  if (workspaceIds !== null) {
    workspaceBackups = [];
    for (const workspaceId of workspaceIds) {
      throwIfAborted();
      const summary = await observe(
        'security_posture_workspace_backup_inspect_failed',
        fileWorkerInspectWorkspaceBackupPosture({ dataRoot: ports.dataRoot, workspaceId }, signal)
      );
      throwIfAborted();
      if (summary === null) {
        workspaceBackups = null;
        break;
      }
      workspaceBackups.push(summary);
    }
  }

  return evaluateSecurityPosture({
    now,
    mode: ports.mode,
    openKitConfig: config,
    releaseIdentity: ports.releaseIdentity,
    runtimeConfigStatus: ports.runtimeConfigStatus(),
    ...(capturedBootLaunchView ? { bootDrift } : {}),
    appUpdateConfigured: ports.appUpdateConfigured(),
    listener: ports.listenerPosture(),
    auth,
    nanoHostTokens,
    vaultHealth: ports.vault.backend().health().state,
    vaultKeyFile,
    vaultLegacyToolGrants,
    dataRootBackups,
    workspaceBackups,
    lastDailyReportAt,
  });
}
