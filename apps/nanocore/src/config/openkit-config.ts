import { join } from 'node:path';

import {
  type OpenKitConfig as AuthoredOpenKitConfig,
  OpenKitConfigSchema,
} from '@openkit/config-schema';
import { readRetainedV1 } from '@openkit/protocol';
import { z } from 'zod';

import { isLoopbackHost } from '../auth/loopback-host.js';
import { parseJsoncObject } from './jsonc.js';
import { BootConfigError, type CoreMode } from './mode.js';
import { unknownConfigKeyMessage, unknownConfigKeys } from './unknown-config-keys.js';

/** Resolved settings also represent the absent-file default; retained files require the authored marker. */
export type OpenKitConfig = Omit<AuthoredOpenKitConfig, 'schemaVersion'> & { schemaVersion?: 1 };
export { OpenKitConfigSchema };

/**
 * OpenKit config loader diagnostic.
 */
export interface OpenKitConfigDiagnostic {
  /** Human-readable diagnostic message. */
  message: string;
  /** Diagnostic severity. */
  severity: 'warning';
}

/**
 * Source selected by the OpenKit config loader.
 */
export type OpenKitConfigSource = 'absent' | 'config';

/**
 * OpenKit config loader result.
 */
export interface OpenKitConfigLoadResult {
  /** Parsed operator config. */
  config: OpenKitConfig;
  /** Diagnostics emitted while loading the config source. */
  diagnostics: OpenKitConfigDiagnostic[];
  /** Selected source path when a file was loaded. */
  path?: string;
  /** Selected source kind. */
  source: OpenKitConfigSource;
}

/**
 * Returns the OpenKit config path for one data root.
 *
 * @param dataRoot Data root directory.
 * @returns Absolute or relative path to data/config/server.jsonc.
 */
export function openKitConfigPath(dataRoot = 'data'): string {
  return join(dataRoot, 'config', 'server.jsonc');
}

/**
 * Parses and validates OpenKit config from pre-read text without touching the filesystem.
 *
 * @param content File text, or null when the file is absent.
 * @param configPath Config file path used for diagnostics.
 * @returns Parsed config, selected source, and diagnostics.
 */
export function parseOpenKitConfigWithDiagnosticsFromText(
  content: string | null,
  configPath: string
): OpenKitConfigLoadResult {
  if (content === null) return { config: {}, diagnostics: [], source: 'absent' };
  return { ...parseConfigText(content, configPath), path: configPath, source: 'config' };
}

/**
 * Parses and validates one OpenKit config file's text.
 *
 * @param text Raw JSONC text.
 * @param configPath Config file path used in diagnostics.
 * @returns Parsed OpenKit config.
 * @throws BootConfigError when validation fails.
 */
function parseConfigText(
  text: string,
  configPath: string
): Pick<OpenKitConfigLoadResult, 'config' | 'diagnostics'> {
  const parsedJsonc = parseJsoncObject(text, configPath);
  let parsedConfig: ReturnType<typeof OpenKitConfigSchema.safeParse>;
  try {
    parsedConfig = readRetainedV1(parsedJsonc, (record) => OpenKitConfigSchema.safeParse(record));
  } catch (cause) {
    throw new BootConfigError(
      'invalid_openkit_config',
      `Invalid OpenKit config ${configPath}: Unsupported retained record format.`,
      { cause }
    );
  }

  if (!parsedConfig.success) {
    throw new BootConfigError(
      'invalid_openkit_config',
      `Invalid OpenKit config ${configPath}: ${z.prettifyError(parsedConfig.error)}`
    );
  }

  return {
    config: parsedConfig.data,
    diagnostics: unknownConfigKeys('server', parsedJsonc, parsedConfig.data).map((key) => ({
      message: unknownConfigKeyMessage(key),
      severity: 'warning',
    })),
  };
}

/**
 * Environment shape used by bind-host resolution.
 */
interface BindHostEnv {
  /** Optional host override for the HTTP listener. */
  OPENKIT_BIND_HOST?: string;
  /** Optional port override for the HTTP listener. */
  PORT?: string;
}

/**
 * Resolves the HTTP bind host for NanoCore.
 *
 * @param env Environment variables to inspect.
 * @param mode Resolved NanoCore runtime mode.
 * @param config Loaded operator configuration.
 * @returns Bind host. Local mode defaults to loopback.
 * @throws Error when local mode selects a non-loopback host, regardless of TLS configuration.
 */
export function resolveBindHost(
  env: BindHostEnv,
  mode: CoreMode,
  config: Pick<OpenKitConfig, 'server'> = {}
): string {
  const host =
    env.OPENKIT_BIND_HOST ||
    (config.server?.bind?.host ?? (mode === 'local' ? '127.0.0.1' : '0.0.0.0'));
  if (mode === 'local' && !isLoopbackHost(host))
    throw new Error('Local mode requires a loopback bind host.');
  return host;
}

/**
 * Resolves the HTTP listener port.
 *
 * @param env Environment variables to inspect.
 * @param config Loaded operator configuration.
 * @returns Valid listener port.
 * @throws Error when the environment port is not an integer in the TCP port range.
 */
export function resolveBindPort(
  env: BindHostEnv,
  config: Pick<OpenKitConfig, 'server'> = {}
): number {
  const value = env.PORT === undefined ? (config.server?.bind?.port ?? 3000) : Number(env.PORT);

  if (!Number.isInteger(value) || value < 1 || value > 65_535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }

  return value;
}
