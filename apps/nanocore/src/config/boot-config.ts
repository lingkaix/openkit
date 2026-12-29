import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BootV1, BootV1Schema, type CoreMode } from '@openkit/config-schema';
import { policyDigest } from '@openkit/protocol/digest';
import { type ParseError, parse, parseTree, printParseErrorCode } from 'jsonc-parser';
import { OperationError } from '../operation-error-core.js';
import { coreDbPath } from '../storage/fs-layout.js';

/** Maximum UTF-8 size accepted for `DATA_ROOT/config/boot.jsonc`. */
export const MAX_BOOT_CONFIG_BYTES = 64 * 1024;

/** Default local loopback bind host. */
export const DEFAULT_LOCAL_BIND_HOST = '127.0.0.1';

/** Default server bind host. */
export const DEFAULT_SERVER_BIND_HOST = '0.0.0.0';

/** Default HTTP bind port. */
export const DEFAULT_BIND_PORT = 4000;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** Typed process environment selectors honored over boot defaults (S2 §4.6). */
export interface BootProcessEnv {
  readonly OPENKIT_CORE_MODE?: string | undefined;
  readonly OPENKIT_BIND_HOST?: string | undefined;
  readonly PORT?: string | undefined;
  readonly BETTER_AUTH_SECRET?: string | undefined;
  readonly BETTER_AUTH_URL?: string | undefined;
  readonly OPENKIT_TLS_CERT_FILE?: string | undefined;
  readonly OPENKIT_TLS_KEY_FILE?: string | undefined;
  readonly OTEL_EXPORTER_OTLP_ENDPOINT?: string | undefined;
}

/** Non-secret resolved process launch view captured once at boot for restart-drift diagnostics. */
export interface BootLaunchView {
  readonly mode: CoreMode;
  readonly bindHost: string;
  readonly bindPort: number;
  readonly tlsEnabled: boolean;
  readonly tlsCertFile: string | null;
  readonly tlsKeyFile: string | null;
  readonly vaultKeyFilePath: string | null;
  readonly nanohost: {
    readonly bindHost: string;
    readonly bindPort: number;
    readonly rendezvousUrl: string;
    readonly identityId: string;
    /** Canonical sorted set of additional enrolled NanoHost identity IDs captured at startup. */
    readonly additionalIdentityIds?: readonly string[] | undefined;
    readonly deploymentId: string | null;
    readonly credentialRef: string;
    /** Non-secret digest of configured NanoHost credential slot paths (never opens files or leaks paths). */
    readonly credentialSlotsDigest?: string | undefined;
  } | null;
  readonly authUrlOverride: string | null;
  readonly bootFilePresent: boolean;
  readonly bootDocumentDigest: string | null;
  /** Non-secret launch environment overrides captured once at startup. */
  readonly envOverrides?:
    | {
        readonly mode?: CoreMode | null | undefined;
        readonly bindHost: string | null;
        readonly bindPort: number | null;
      }
    | undefined;
}

/** Observed boot-input drift compared to the captured non-secret launch view (restart-only). */
export interface BootDriftReport {
  readonly restartRequired: boolean;
  readonly changedFields: readonly string[];
  readonly observedBootFilePresent: boolean;
  /** True when on-disk `boot.jsonc` could not be read or validated during observation. */
  readonly unreadableOnDisk?: boolean | undefined;
}

/** Result of loading and validating pre-database process boot inputs. */
export interface ResolvedBootConfig {
  readonly document: BootV1 | null;
  readonly launchView: BootLaunchView;
}

/** Exact path to the read-only process bootstrap document. */
export function bootConfigPath(dataRoot: string): string {
  return join(dataRoot, 'config', 'boot.jsonc');
}

/** Exact legacy path that marks a Data Root or backup from an earlier release. */
export function legacyMixedServerConfigPath(dataRoot: string): string {
  return join(dataRoot, 'config', 'server.jsonc');
}

export const EARLIER_RELEASE_ROOT_REFUSAL =
  'This Data Root comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.';

export const EARLIER_RELEASE_BACKUP_REFUSAL =
  'This whole-Server backup comes from an earlier release. This release supports a fresh install only. Nothing was changed. Install a fresh Data Root, or restore only a whole-Server backup made by this release.';

export const EARLIER_RELEASE_MARKER_UNSAFE_REFUSAL =
  'This Data Root cannot be admitted because config/server.jsonc is unreadable or is not a regular file. Nothing was changed.';

/**
 * One authority decision for startup and whole-Server backup admission.
 * Presence of `config/server.jsonc` refuses. An unreadable parent or a non-regular entry fails closed.
 */
export function assertEarlierReleaseRootRefused(
  dataRoot: string,
  kind: 'root' | 'backup' = 'root'
): void {
  const markerPath = legacyMixedServerConfigPath(dataRoot);
  let metadata: ReturnType<typeof lstatSync> | undefined;
  try {
    metadata = lstatSync(markerPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    throw new OperationError(
      'unconverted_root_requires_stopped_conversion',
      EARLIER_RELEASE_MARKER_UNSAFE_REFUSAL,
      409,
      { cause: error }
    );
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new OperationError(
      'unconverted_root_requires_stopped_conversion',
      EARLIER_RELEASE_MARKER_UNSAFE_REFUSAL,
      409
    );
  }
  throw new OperationError(
    'unconverted_root_requires_stopped_conversion',
    kind === 'backup' ? EARLIER_RELEASE_BACKUP_REFUSAL : EARLIER_RELEASE_ROOT_REFUSAL,
    409
  );
}

/** Exclusive standing-configuration authority class of one Data Root (S2 §§4.6, 5.4). */
export type DataRootConfigAuthority = 'unconverted-legacy' | 'unconverted-mixed' | 's2-sqlite';

/**
 * Classifies whether a Data Root holds an unconverted legacy file config, an unconverted mixed
 * state, or an S2 SQLite standing-configuration root. Never creates or mutates files or databases.
 *
 * When `hasActiveS2Config` is true (either from live S2 publication/hydration or persisted SQLite
 * `config_heads` evidence), the presence of legacy `config/server.jsonc` alone is classified as
 * `'unconverted-mixed'` even when `config/boot.jsonc` is absent (fileless local S2 root).
 */
export function classifyDataRootConfigAuthority(
  dataRoot: string,
  options?: { readonly hasActiveS2Config?: boolean | undefined }
): DataRootConfigAuthority {
  const hasLegacyServer = existsSync(legacyMixedServerConfigPath(dataRoot));
  const hasBootFile = existsSync(bootConfigPath(dataRoot));
  if (hasLegacyServer && (hasBootFile || Boolean(options?.hasActiveS2Config))) {
    return 'unconverted-mixed';
  }
  if (hasLegacyServer) return 'unconverted-legacy';
  return 's2-sqlite';
}

/**
 * Fails closed when a caller attempts an S2 SQLite configuration write (`config.apply` or
 * `config.bundle-apply`) on an unconverted or mixed Data Root carrying `config/server.jsonc`,
 * preventing competing active values between legacy files and SQLite `config_heads`.
 */
export function assertS2ConfigWriteAdmitted(dataRoot: string, hasActiveS2Config = false): void {
  const authority = classifyDataRootConfigAuthority(dataRoot, { hasActiveS2Config });
  if (authority === 'unconverted-mixed' || authority === 'unconverted-legacy') {
    throw new OperationError(
      'unconverted_root_requires_stopped_conversion',
      EARLIER_RELEASE_ROOT_REFUSAL,
      409
    );
  }
}

/**
 * Classifies whether a Data Root uses active S2 SQLite configuration authority, refusing any
 * unconverted mixed root (`config/server.jsonc` alongside `config/boot.jsonc` or SQLite config
 * authority) before any caller decides between S2 SQLite and legacy file paths.
 */
export function isActiveS2ConfigRoot(dataRoot: string, hasActiveS2Config: boolean): boolean {
  const authority = classifyDataRootConfigAuthority(dataRoot, { hasActiveS2Config });
  if (authority === 'unconverted-mixed') {
    throw new OperationError(
      'unconverted_mixed_root',
      'Refusing legacy file configuration read or validation: legacy config/server.jsonc coexists with S2 Boot or SQLite configuration authority.',
      409
    );
  }
  return authority === 's2-sqlite' && (existsSync(bootConfigPath(dataRoot)) || hasActiveS2Config);
}

/**
 * Fails closed on legacy file configuration reads, listing, or validation when a Data Root is in
 * an unconverted mixed state (`409 unconverted_mixed_root`) or is an active S2 SQLite
 * configuration root (`409 legacy_config_retired_on_s2_root`), keeping one exclusive authority.
 */
export function assertLegacyFileConfigReadAdmitted(
  dataRoot: string,
  hasActiveS2Config: boolean
): void {
  if (isActiveS2ConfigRoot(dataRoot, hasActiveS2Config)) {
    throw new OperationError(
      'legacy_config_retired_on_s2_root',
      'Legacy configuration file listing, reading, and validation are retired on S2 SQLite configuration roots. Use config.* operations or runtime.schemas instead.',
      409
    );
  }
}

/**
 * Fails closed when a caller attempts legacy file config mutations or `runtime.reload` on an
 * unconverted mixed root or on an S2 SQLite configuration root (`config/boot.jsonc` present or
 * active S2 SQLite revisions committed), preventing competing file values from overriding SQLite.
 */
export function assertLegacyFileConfigWriteAdmitted(
  dataRoot: string,
  hasActiveS2Config: boolean
): void {
  const authority = classifyDataRootConfigAuthority(dataRoot, { hasActiveS2Config });
  if (authority === 'unconverted-mixed') {
    throw new OperationError(
      'unconverted_mixed_root',
      'Refusing legacy file configuration mutation or reload: legacy config/server.jsonc coexists with S2 Boot or SQLite configuration authority.',
      409
    );
  }
  if (authority === 's2-sqlite' && (existsSync(bootConfigPath(dataRoot)) || hasActiveS2Config)) {
    throw new OperationError(
      'legacy_config_retired_on_s2_root',
      'Legacy configuration file mutations and runtime.reload are retired on S2 SQLite configuration roots. Use config.* operations or runtime.tls-renew instead.',
      409
    );
  }
}

/** Strictly parses bounded JSONC text, rejecting duplicate decoded keys at every depth. */
export function parseStrictBootJsonc(text: string, sourceName = 'config/boot.jsonc'): unknown {
  if (Buffer.byteLength(text, 'utf8') > MAX_BOOT_CONFIG_BYTES) {
    throw new OperationError(
      'invalid_boot_config',
      `${sourceName} exceeds the maximum allowed size of ${MAX_BOOT_CONFIG_BYTES} bytes.`,
      400
    );
  }
  const errors: ParseError[] = [];
  const tree = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0 || !tree || tree.type !== 'object') {
    const detail = errors
      .map((err) => `${printParseErrorCode(err.error)}@${err.offset}`)
      .join(', ');
    throw new OperationError(
      'invalid_boot_config',
      `Malformed JSONC in ${sourceName}${detail ? `: ${detail}` : ''}.`,
      400
    );
  }
  const checkDuplicates = (node: NonNullable<typeof tree>): void => {
    if (node.type === 'object' && node.children) {
      const seen = new Set<string>();
      for (const prop of node.children) {
        const keyNode = prop.children?.[0];
        const valueNode = prop.children?.[1];
        if (!keyNode || typeof keyNode.value !== 'string') {
          throw new OperationError(
            'invalid_boot_config',
            `Malformed property in ${sourceName}.`,
            400
          );
        }
        if (seen.has(keyNode.value)) {
          throw new OperationError(
            'invalid_boot_config',
            `Duplicate JSONC key "${keyNode.value}" in ${sourceName}.`,
            400
          );
        }
        seen.add(keyNode.value);
        if (valueNode) checkDuplicates(valueNode);
      }
    } else if (node.type === 'array' && node.children) {
      for (const child of node.children) checkDuplicates(child);
    }
  };
  checkDuplicates(tree);
  const parsed = parse(text, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  }) as unknown;
  if (errors.length > 0 || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OperationError('invalid_boot_config', `Invalid JSONC object in ${sourceName}.`, 400);
  }
  return parsed;
}

function readLayoutDeploymentIdIfPresent(dataRoot: string): string | null {
  const layoutPath = join(dataRoot, 'server', 'layout.json');
  if (!existsSync(layoutPath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(layoutPath, 'utf8')) as unknown;
  } catch (cause) {
    throw new OperationError(
      'invalid_boot_config',
      'server/layout.json is unreadable or invalid JSON.',
      500,
      {
        cause,
      }
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new OperationError(
      'invalid_boot_config',
      'server/layout.json must be a JSON object.',
      500
    );
  }
  const deploymentId = (parsed as { deploymentId?: unknown }).deploymentId;
  return typeof deploymentId === 'string' && deploymentId.length > 0 ? deploymentId : null;
}

function parsePortSelector(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  if (!/^[1-9][0-9]{0,4}$/.test(raw.trim())) {
    throw new OperationError('invalid_boot_config', `Invalid PORT value: "${raw}".`, 400);
  }
  const port = Number(raw.trim());
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new OperationError('invalid_boot_config', `PORT out of valid TCP range: ${raw}.`, 400);
  }
  return port;
}

function parseModeSelector(raw: string | undefined): CoreMode | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const trimmed = raw.trim();
  if (trimmed === 'local' || trimmed === 'server') return trimmed;
  throw new OperationError(
    'invalid_boot_config',
    `Invalid OPENKIT_CORE_MODE "${trimmed}"; expected "local" or "server".`,
    400
  );
}

function validateCleanOriginUrl(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch (error) {
    throw new OperationError('invalid_boot_config', `${label} must be a valid HTTP(S) URL.`, 400, {
      cause: error,
    });
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) {
    throw new OperationError(
      'invalid_boot_config',
      `${label} must be a credential-free HTTP(S) URL.`,
      400
    );
  }
  return url.origin;
}

/**
 * Loads and validates pre-database process bootstrap inputs (`DATA_ROOT/config/boot.jsonc` + env).
 *
 * Enforces S2 §4.6:
 * - Never creates, edits, renames, or deletes `boot.jsonc`.
 * - Refuses an unconverted mixed root carrying `config/server.jsonc`.
 * - Allows a fileless fresh local launch, while refusing to infer local mode on an established
 *   server root whose boot configuration is missing.
 * - Validates TLS pair completeness, distinct App/NanoHost listener ports, loopback constraint in
 *   local mode, external auth secret in server mode, and optional `deploymentId` match against
 *   `server/layout.json`.
 */
export function loadBootConfig(options: {
  readonly dataRoot: string;
  readonly env?: BootProcessEnv | undefined;
  readonly explicitMode?: CoreMode | undefined;
  readonly isEstablishedRoot?: boolean | undefined;
  readonly verifyExternalFilesExist?: boolean | undefined;
  readonly skipEnvSecretCheck?: boolean | undefined;
}): ResolvedBootConfig {
  const { dataRoot, env = process.env as BootProcessEnv } = options;

  // Any earlier-release marker is refused before Boot is read or a database is opened.
  assertEarlierReleaseRootRefused(dataRoot);

  const bootPath = bootConfigPath(dataRoot);
  const bootFilePresent = existsSync(bootPath);
  let document: BootV1 | null = null;
  let bootDocumentDigest: string | null = null;

  if (bootFilePresent) {
    const stat = lstatSync(bootPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new OperationError(
        'invalid_boot_config',
        'config/boot.jsonc must be a regular file, not a symlink or directory.',
        400
      );
    }
    const rawText = readFileSync(bootPath, 'utf8');
    const rawObj = parseStrictBootJsonc(rawText, 'config/boot.jsonc');
    const parsed = BootV1Schema.safeParse(rawObj);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new OperationError(
        'invalid_boot_config',
        `Invalid config/boot.jsonc: ${first ? `${first.path.join('.') || 'root'}: ${first.message}` : 'validation failed'}.`,
        400
      );
    }
    document = parsed.data;
    bootDocumentDigest = policyDigest(['openkit.boot.v1', document]);
  }

  const envMode = parseModeSelector(env.OPENKIT_CORE_MODE);
  const established =
    options.isEstablishedRoot ??
    (existsSync(join(dataRoot, 'server', 'layout.json')) || existsSync(coreDbPath(dataRoot)));

  let mode: CoreMode;
  if (options.explicitMode !== undefined) {
    mode = options.explicitMode;
  } else if (envMode !== undefined) {
    mode = envMode;
  } else if (document?.mode !== undefined) {
    mode = document.mode;
  } else if (established) {
    throw new OperationError(
      'missing_boot_mode',
      'Established Data Root requires an explicit deployment mode in config/boot.jsonc or OPENKIT_CORE_MODE; missing boot mode cannot be inferred as local.',
      400
    );
  } else {
    // Fresh fileless local launch.
    mode = 'local';
  }

  const bindHost =
    env.OPENKIT_BIND_HOST?.trim() ||
    document?.server?.bind.host ||
    (mode === 'local' ? DEFAULT_LOCAL_BIND_HOST : DEFAULT_SERVER_BIND_HOST);

  if (mode === 'local' && !LOOPBACK_HOSTS.has(bindHost)) {
    throw new OperationError(
      'invalid_boot_config',
      `Local mode requires a loopback bind host (127.0.0.1, localhost, or ::1); got "${bindHost}".`,
      400
    );
  }

  const envPort = parsePortSelector(env.PORT);
  const bindPort = envPort ?? document?.server?.bind.port ?? DEFAULT_BIND_PORT;

  if (document?.nanohost && document.nanohost.bind.port === bindPort) {
    throw new OperationError(
      'invalid_boot_config',
      `App bind port (${bindPort}) and NanoHost bind port (${document.nanohost.bind.port}) must be distinct.`,
      400
    );
  }

  // TLS pair completeness check.
  const tlsCertFile = env.OPENKIT_TLS_CERT_FILE?.trim() || null;
  const tlsKeyFile = env.OPENKIT_TLS_KEY_FILE?.trim() || null;
  if ((tlsCertFile === null) !== (tlsKeyFile === null)) {
    throw new OperationError(
      'invalid_boot_config',
      'OPENKIT_TLS_CERT_FILE and OPENKIT_TLS_KEY_FILE must both be set or both omitted.',
      400
    );
  }

  // Auth secret check for server mode (skipped for secret-free post-launch drift observation).
  if (mode === 'server' && !options.skipEnvSecretCheck) {
    const authSecret = env.BETTER_AUTH_SECRET?.trim() ?? '';
    if (authSecret.length < 32) {
      throw new OperationError(
        'missing_auth_secret',
        'Server mode requires BETTER_AUTH_SECRET (at least 32 characters) in process environment.',
        400
      );
    }
  }

  const authUrlOverride = env.BETTER_AUTH_URL?.trim()
    ? validateCleanOriginUrl(env.BETTER_AUTH_URL.trim(), 'BETTER_AUTH_URL')
    : null;

  // Deployment assertion must match server/layout.json if both are present.
  const layoutDeploymentId = readLayoutDeploymentIdIfPresent(dataRoot);
  if (
    document?.nanohost?.deploymentId &&
    layoutDeploymentId &&
    document.nanohost.deploymentId !== layoutDeploymentId
  ) {
    throw new OperationError(
      'deployment_id_mismatch',
      `config/boot.jsonc nanohost.deploymentId (${document.nanohost.deploymentId}) does not match server/layout.json (${layoutDeploymentId}).`,
      409
    );
  }

  const vaultKeyFilePath = document?.vault?.encryptedFile?.keyFilePath ?? null;
  if (options.verifyExternalFilesExist) {
    if (vaultKeyFilePath && !existsSync(vaultKeyFilePath)) {
      throw new OperationError(
        'missing_vault_key_file',
        'Configured external Vault key file does not exist.',
        400
      );
    }
    if (tlsCertFile && !existsSync(tlsCertFile)) {
      throw new OperationError(
        'missing_tls_file',
        'Configured TLS certificate file does not exist.',
        400
      );
    }
    if (tlsKeyFile && !existsSync(tlsKeyFile)) {
      throw new OperationError('missing_tls_file', 'Configured TLS key file does not exist.', 400);
    }
  }

  const launchView: BootLaunchView = {
    mode,
    bindHost,
    bindPort,
    tlsEnabled: tlsCertFile !== null && tlsKeyFile !== null,
    tlsCertFile,
    tlsKeyFile,
    vaultKeyFilePath,
    nanohost: document?.nanohost
      ? {
          bindHost: document.nanohost.bind.host,
          bindPort: document.nanohost.bind.port,
          rendezvousUrl: document.nanohost.rendezvousUrl,
          identityId: document.nanohost.identityId,
          additionalIdentityIds: canonicalAdditionalIdentityIds(
            document.nanohost.additionalIdentityIds
          ),
          deploymentId: document.nanohost.deploymentId ?? null,
          credentialRef: document.nanohost.credentialRef,
          credentialSlotsDigest: policyDigest([
            'openkit.boot.nanohost.credential-slots.v1',
            {
              A: {
                secretPath: document.nanohost.credentialSlots.A.secretPath,
                companionPath: document.nanohost.credentialSlots.A.companionPath,
              },
              B: {
                secretPath: document.nanohost.credentialSlots.B.secretPath,
                companionPath: document.nanohost.credentialSlots.B.companionPath,
              },
            },
          ]),
        }
      : null,
    authUrlOverride,
    bootFilePresent,
    bootDocumentDigest,
    envOverrides: {
      mode: options.explicitMode ?? envMode ?? null,
      bindHost: env.OPENKIT_BIND_HOST?.trim() || null,
      bindPort: envPort ?? null,
    },
  };

  return { document, launchView };
}

/** Normalizes optional additional NanoHost identity IDs into a canonical code-unit-sorted set. */
function canonicalAdditionalIdentityIds(ids: readonly string[] | undefined): readonly string[] {
  if (!ids || ids.length === 0) return [];
  return [...new Set(ids)].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
}

function sameStringList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Reconstructs the fixed non-secret launch environment selectors from a captured launch view. */
function launchComparisonEnv(captured: BootLaunchView): BootProcessEnv {
  const modeOverride =
    captured.envOverrides === undefined ? captured.mode : (captured.envOverrides.mode ?? null);
  return {
    ...(modeOverride ? { OPENKIT_CORE_MODE: modeOverride } : {}),
    ...(captured.envOverrides?.bindHost
      ? { OPENKIT_BIND_HOST: captured.envOverrides.bindHost }
      : {}),
    ...(captured.envOverrides?.bindPort !== undefined && captured.envOverrides.bindPort !== null
      ? { PORT: String(captured.envOverrides.bindPort) }
      : {}),
    ...(captured.tlsCertFile ? { OPENKIT_TLS_CERT_FILE: captured.tlsCertFile } : {}),
    ...(captured.tlsKeyFile ? { OPENKIT_TLS_KEY_FILE: captured.tlsKeyFile } : {}),
    ...(captured.authUrlOverride ? { BETTER_AUTH_URL: captured.authUrlOverride } : {}),
  };
}

/**
 * Compares observable on-disk `boot.jsonc` inputs against the captured non-secret launch view.
 * Preserves actual launch selector precedence (never masking a file-chosen mode as an environment
 * override), reports only effective resolved setting changes (never bare document-digest churn),
 * never rebinds listeners, and never speculates about future process environment variables (S2 §4.8).
 */
export function compareBootLaunchView(
  dataRoot: string,
  captured: BootLaunchView,
  currentEnv?: BootProcessEnv
): BootDriftReport {
  const bootPath = bootConfigPath(dataRoot);
  const observedPresent = existsSync(bootPath);
  const changedFields: string[] = [];
  const effectiveEnv = currentEnv ?? launchComparisonEnv(captured);

  try {
    const next = loadBootConfig({
      dataRoot,
      env: effectiveEnv,
      explicitMode: !observedPresent && !captured.bootFilePresent ? captured.mode : undefined,
      skipEnvSecretCheck: true,
    }).launchView;

    if (next.mode !== captured.mode) changedFields.push('mode');
    if (next.bindHost !== captured.bindHost) changedFields.push('server.bind.host');
    if (next.bindPort !== captured.bindPort) changedFields.push('server.bind.port');
    if (next.vaultKeyFilePath !== captured.vaultKeyFilePath) {
      changedFields.push('vault.encryptedFile.keyFilePath');
    }
    if ((next.nanohost === null) !== (captured.nanohost === null)) {
      changedFields.push('nanohost.bind');
    } else if (next.nanohost && captured.nanohost) {
      if (
        next.nanohost.bindHost !== captured.nanohost.bindHost ||
        next.nanohost.bindPort !== captured.nanohost.bindPort
      ) {
        changedFields.push('nanohost.bind');
      }
      if (next.nanohost.rendezvousUrl !== captured.nanohost.rendezvousUrl) {
        changedFields.push('nanohost.rendezvousUrl');
      }
      if (
        next.nanohost.identityId !== captured.nanohost.identityId ||
        !sameStringList(
          canonicalAdditionalIdentityIds(next.nanohost.additionalIdentityIds),
          canonicalAdditionalIdentityIds(captured.nanohost.additionalIdentityIds)
        ) ||
        next.nanohost.deploymentId !== captured.nanohost.deploymentId ||
        next.nanohost.credentialRef !== captured.nanohost.credentialRef ||
        next.nanohost.credentialSlotsDigest !== captured.nanohost.credentialSlotsDigest
      ) {
        changedFields.push('nanohost.transport');
      }
    }
  } catch {
    return {
      restartRequired: false,
      changedFields: [],
      observedBootFilePresent: observedPresent,
      unreadableOnDisk: true,
    };
  }

  return {
    restartRequired: changedFields.length > 0,
    changedFields,
    observedBootFilePresent: observedPresent,
    unreadableOnDisk: false,
  };
}
