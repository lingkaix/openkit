#!/usr/bin/env node
/** Install only the committed, checksum-bound development security tools. */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

/** Refuse modified tool bytes before extraction or execution. */
export function verifyToolDownload(bytes, sha256) {
  if (
    !/^[a-f0-9]{64}$/u.test(sha256 ?? '') ||
    createHash('sha256').update(bytes).digest('hex') !== sha256
  )
    throw Error('Security tool checksum mismatch');
}

const RETRYABLE_TOOL_HTTP = new Set([429, 502, 503, 504]);

function toolAbortRace(signal) {
  let cleanup = () => {};
  const promise = new Promise((_, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Security tool download timeout'));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    cleanup = () => signal.removeEventListener('abort', onAbort);
  });
  promise.catch(() => {});
  return { promise, cleanup };
}

/** Download tool bytes with bounded retries and per-attempt timeout using Node built-ins only for isolated Docker stages. */
export async function downloadVerifiedToolBytes(
  url,
  sha256,
  { attempts = 3, timeoutMs = 60000, baseDelayMs = 250, fetchImpl = fetch } = {}
) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('Security tool download timeout')),
      timeoutMs
    );
    const race = toolAbortRace(controller.signal);
    let response;
    try {
      response = await Promise.race([fetchImpl(url, { signal: controller.signal }), race.promise]);
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        const failure = new Error(`Security tool download failed (${response.status})`);
        failure.retryable = RETRYABLE_TOOL_HTTP.has(response.status);
        throw failure;
      }
      const bytes = Buffer.from(await Promise.race([response.arrayBuffer(), race.promise]));
      try {
        verifyToolDownload(bytes, sha256);
      } catch (checksumError) {
        checksumError.retryable = false;
        throw checksumError;
      }
      return bytes;
    } catch (error) {
      await response?.body?.cancel?.().catch(() => {});
      const retryable =
        error?.retryable === true ||
        (error?.retryable !== false &&
          (error?.name === 'AbortError' ||
            error?.name === 'TimeoutError' ||
            error?.name === 'TypeError' ||
            /download timeout|premature close|terminated|socket hang up/iu.test(
              error?.message ?? ''
            )));
      if (!retryable || attempt + 1 >= attempts) throw error;
    } finally {
      clearTimeout(timer);
      race.cleanup();
    }
    if (baseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** attempt));
    }
  }
  throw Error('Security tool download failed');
}

/** Install a named tool from its fixed release; platform selection never changes its version. */
export async function installSecurityTool({
  tool,
  directory,
  architecture = process.arch,
  fetchImpl = fetch,
}) {
  const pins = JSON.parse(readFileSync(new URL('./security-tools.json', import.meta.url), 'utf8'));
  const pin = pins[tool];
  const platform = { x64: 'amd64', arm64: 'arm64' }[architecture];
  const asset = pin?.platforms?.[platform];
  if (process.platform !== 'linux' || !asset) throw Error('Unsupported security tool or platform');
  const bytes = await downloadVerifiedToolBytes(asset.url, asset.sha256, { fetchImpl });
  const temporary = mkdtempSync(join(tmpdir(), 'openkit-security-tools-'));
  try {
    const archive = join(temporary, 'download');
    const binary = join(temporary, tool);
    writeFileSync(archive, bytes, { flag: 'wx' });
    if (asset.member) {
      const executable = execFileSync('tar', ['-xOf', archive, asset.member], {
        maxBuffer: 256 * 1024 * 1024,
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      writeFileSync(binary, executable, { flag: 'wx', mode: 0o755 });
    } else {
      copyFileSync(archive, binary);
      chmodSync(binary, 0o755);
    }
    mkdirSync(resolve(directory), { recursive: true });
    copyFileSync(binary, join(resolve(directory), tool));
    chmodSync(join(resolve(directory), tool), 0o755);
    console.log(`Installed ${tool} ${pin.version} with verified SHA-256`);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function toolPins() {
  return JSON.parse(readFileSync(new URL('./security-tools.json', import.meta.url), 'utf8'));
}

/** The version line a gate accepts for one pinned binary. */
function expectedVersion(name, version) {
  if (name === 'zizmor') return `zizmor ${version}`;
  if (name === 'osv-scanner') return `osv-scanner version: ${version}`;
  return version;
}

/**
 * Refuse a missing or unpinned gate binary. The gate does not skip and does not download.
 *
 * @param {string} name Tool key in scripts/security-tools.json.
 * @param {NodeJS.ProcessEnv} [env] Environment for the version probe.
 */
export function requireTool(name, env = process.env) {
  const version = toolPins()[name]?.version;
  if (!version) throw Error(`Unknown security tool ${name}`);
  const probe = spawnSync(name, ['--version'], { encoding: 'utf8', env, timeout: 10000 });
  const stdout = (probe.stdout ?? '').trim();
  const observed = name === 'zizmor' ? stdout : (stdout.split('\n')[0]?.trim() ?? '');
  const found = probe.error || probe.status !== 0 || !observed ? 'absent' : observed;
  if (found !== expectedVersion(name, version)) {
    const environment =
      env?.OPENKIT_TEST_ENVIRONMENT || process.env.OPENKIT_TEST_ENVIRONMENT || 'unset';
    throw Error(
      `${name} ${version} required by this gate; found ${found} in environment ${environment}. Install: pnpm security:tools --tool ${name} --directory <dir on PATH>. Pin: scripts/security-tools.json`
    );
  }
}

/** Install every manifest entry, or one named tool, into the destination. */
async function main() {
  const { values } = parseArgs({
    options: {
      all: { type: 'boolean' },
      tool: { type: 'string' },
      directory: { type: 'string' },
    },
  });
  if (!values.directory || Boolean(values.all) === Boolean(values.tool))
    throw Error(
      'Use --all --directory <tool-directory> or --tool <name> --directory <tool-directory>'
    );
  const names = values.all ? Object.keys(toolPins()) : [values.tool];
  for (const tool of names) await installSecurityTool({ tool, directory: values.directory });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error('Security tool installation failed; no unverified tool was installed');
    process.exitCode = 1;
  });
