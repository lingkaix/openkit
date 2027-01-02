/** Shared release evidence: credential-safe retention, canonical identities and single-shot effects. */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, promises as fs, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CREDENTIAL_PATTERN } from './credential-patterns.mjs';
import { isDirectStableTag, parseVersionTag } from './lib/release-version.mjs';

const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EPIPE',
  'ERR_STREAM_PREMATURE_CLOSE',
]);

const CANDIDATE_DIGEST = /^sha256:[a-f0-9]{64}$/;

function candidateTag(tag) {
  if (isDirectStableTag(tag)) return true;
  try {
    return parseVersionTag(tag).includes('-');
  } catch {
    return false;
  }
}

function requireCandidateFact(value, message) {
  if (!value) throw Error(`Candidate refused: ${message}`);
}

/** Apply immutable platform identity rules before index construction and before promotion. */
export function validateCandidatePlatform(entry, { repository, sha: source, tag, image }) {
  requireCandidateFact(CANDIDATE_DIGEST.test(entry.digest ?? ''), 'platform digest');
  requireCandidateFact(
    entry.labels?.['org.opencontainers.image.source'] === `https://github.com/${repository}` &&
      entry.labels['org.opencontainers.image.revision'] === source &&
      entry.labels['org.opencontainers.image.version'] === tag.slice(1),
    'OCI source/revision/version'
  );
  requireCandidateFact(
    entry.smoke?.sha === source &&
      entry.smoke.digest === entry.digest &&
      entry.smoke.conclusion === 'success',
    'exact-P digest smoke'
  );
  if (image.kind === 'app')
    requireCandidateFact(
      entry.appIdentity?.releaseTag === tag && entry.appIdentity.sourceCommit === source,
      'App identity'
    );
}

/** Index promotion and App builds both require every catalog platform's exact smoke result. */
export function validateCandidatePlatforms(record, { repository, sha: source, tag, image }) {
  requireCandidateFact(
    Array.isArray(record.platforms) &&
      record.platforms.length === image.platforms.length &&
      new Set(image.platforms).size === image.platforms.length,
    'complete platform set'
  );
  for (const platform of image.platforms) {
    const matches = record.platforms.filter((p) => p.platform === platform);
    requireCandidateFact(matches.length === 1, 'unique platform');
    validateCandidatePlatform(matches[0], { repository, sha: source, tag, image });
  }
}

/** Check the complete source, provenance, metadata and exact-digest smoke binding. */
export function validateCandidate(record, { repository, sha: source, tag, inputs, proof, image }) {
  const coordinate = `ghcr.io/${repository.split('/')[0].toLowerCase()}/${image.repository}`;
  requireCandidateFact(
    record?.schemaVersion === 1 && record.repository === repository,
    'repository'
  );
  requireCandidateFact(/^[a-f0-9]{40}$/.test(source) && record.sha === source, 'exact P');
  requireCandidateFact(candidateTag(tag) && record.tag === tag, 'intended release tag');
  requireCandidateFact(/^[a-f0-9]{64}$/.test(inputs) && record.inputs === inputs, 'proved inputs');
  requireCandidateFact(
    proof &&
      Number.isSafeInteger(proof.jobId) &&
      proof.jobId > 0 &&
      Number.isSafeInteger(proof.runId) &&
      proof.runId > 0 &&
      Number.isSafeInteger(proof.attempt) &&
      proof.attempt > 0 &&
      record.provenance?.runId === proof.runId &&
      record.provenance.attempt === proof.attempt,
    'run/latest-attempt provenance'
  );
  requireCandidateFact(
    record.id === image.id &&
      record.image === coordinate &&
      CANDIDATE_DIGEST.test(record.digest ?? ''),
    'image identity'
  );
  validateCandidatePlatforms(record, { repository, sha: source, tag, image });
  return record;
}

/** Registry observations bind the candidate index to precisely the recorded platform manifests. */
export function verifyIndex(record, index) {
  requireCandidateFact(
    Array.isArray(index?.manifests) && index.manifests.length === record.platforms.length,
    'index platform set'
  );
  for (const p of record.platforms)
    requireCandidateFact(
      index.manifests.filter(
        (m) =>
          `${m.platform?.os}/${m.platform?.architecture}` === p.platform && m.digest === p.digest
      ).length === 1,
      'index/platform digest equality'
    );
}

/** Name the Worker image that an App carries, from the index record of the same source, run attempt, and catalog definition. */
export function workerImageOf(record, { repository, sha: source, tag, runId, attempt, image }) {
  requireCandidateFact(
    record?.id === 'worker-runtimes' &&
      record.repository === repository &&
      record.sha === source &&
      record.tag === tag &&
      record.provenance?.runId === runId &&
      record.provenance.attempt === attempt,
    'Worker index of this attempt'
  );
  requireCandidateFact(
    CANDIDATE_DIGEST.test(record.digest ?? '') &&
      Array.isArray(record.platforms) &&
      record.platforms.length > 0 &&
      record.platforms.every((p) => CANDIDATE_DIGEST.test(p.digest ?? '')),
    'Worker index digests'
  );
  requireCandidateFact(
    image &&
      image.id === 'worker-runtimes' &&
      record.image === `ghcr.io/${repository.split('/')[0].toLowerCase()}/${image.repository}`,
    'Worker index repository'
  );
  validateCandidatePlatforms(record, { repository, sha: source, tag, image });
  return {
    reference: `${record.image}@${record.digest}`,
    platforms: record.platforms.map(({ platform, digest }) => ({ platform, digest })),
  };
}

/** HTTP 429 is the sole retryable 4xx exception alongside transient 502/503/504 gateway faults. */
export function isRetryableHttpStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function sleepAsync(delayMs) {
  return delayMs > 0 ? new Promise((resolve) => setTimeout(resolve, delayMs)) : Promise.resolve();
}

function isRetryableFetchError(error) {
  if (!error || error.nonRetryable) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError' || error.name === 'TypeError') {
    return true;
  }
  const code = error.code ?? error.cause?.code;
  if (
    code &&
    (RETRYABLE_NET_CODES.has(code) ||
      String(code).startsWith('UND_ERR_CONNECT') ||
      String(code).startsWith('UND_ERR_HEADERS_TIMEOUT') ||
      String(code).startsWith('UND_ERR_BODY_TIMEOUT') ||
      String(code).startsWith('UND_ERR_SOCKET'))
  ) {
    return true;
  }
  return Boolean(
    error instanceof Error &&
      /HTTP request timeout|Download timeout|premature close|terminated|socket hang up|body timeout/iu.test(
        error.message
      )
  );
}

function abortRace(signal, timeoutMessage) {
  let cleanup = () => {};
  const promise = new Promise((_, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error(timeoutMessage));
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    cleanup = () => signal.removeEventListener('abort', onAbort);
  });
  // Avoid unhandled rejections if the main promise settles before abort fires.
  promise.catch(() => {});
  return { promise, cleanup };
}

/** Execute a read-only HTTP request with bounded retries, full-body deadline and immediate 4xx fail-closed. */
export async function fetchWithRetry(
  url,
  {
    headers,
    redirect = 'error',
    timeoutMs = 30000,
    maxBytes,
    attempts = 3,
    baseDelayMs = 250,
    fetchImpl = fetch,
  } = {}
) {
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw Error('Bounded retry count must be a positive integer');
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('HTTP request timeout')), timeoutMs);
    const race = abortRace(controller.signal, 'HTTP request timeout');
    let response;
    try {
      response = await Promise.race([
        fetchImpl(url, {
          headers,
          redirect,
          signal: controller.signal,
        }),
        race.promise,
      ]);
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        if (!isRetryableHttpStatus(response.status) || attempt + 1 >= attempts) {
          const nonRetryable = new Error(`HTTP request failed with status ${response.status}`);
          nonRetryable.nonRetryable = !isRetryableHttpStatus(response.status);
          throw nonRetryable;
        }
        throw new Error(`HTTP request failed with status ${response.status}`);
      }
      const rawBuf =
        typeof response.arrayBuffer === 'function'
          ? await Promise.race([response.arrayBuffer(), race.promise])
          : Buffer.from(await Promise.race([response.text(), race.promise]), 'utf8');
      const bytes = Buffer.from(rawBuf);
      if (maxBytes !== undefined && bytes.length > maxBytes) {
        const oversize = new Error('HTTP response exceeds maximum size');
        oversize.nonRetryable = true;
        throw oversize;
      }
      const status = response.status ?? 200;
      return new Response(status === 204 || status === 304 ? null : bytes, {
        status,
        statusText: response.statusText ?? '',
        headers: response.headers,
      });
    } catch (error) {
      await response?.body?.cancel?.().catch(() => {});
      if (
        error?.nonRetryable ||
        (!isRetryableFetchError(error) &&
          !(error instanceof Error && /status (?:429|502|503|504)\b/u.test(error.message))) ||
        attempt + 1 >= attempts
      ) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      race.cleanup();
    }
    await sleepAsync(baseDelayMs * 2 ** attempt);
  }
  throw Error('HTTP request retries exhausted');
}

/** Download a file through an isolated temporary path, verifying full body completion and optional checksum before atomic install. */
export async function downloadFileWithRetry(
  url,
  destinationPath,
  {
    headers,
    redirect = 'follow',
    timeoutMs = 60000,
    maxBytes = 256 * 1024 * 1024,
    attempts = 3,
    baseDelayMs = 250,
    verifyBytes,
    fetchImpl = fetch,
  } = {}
) {
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw Error('Bounded retry count must be a positive integer');
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Download timeout')), timeoutMs);
    const race = abortRace(controller.signal, 'Download timeout');
    const tempPath = `${destinationPath}.part-${process.pid}-${attempt}-${randomUUID()}`;
    let response;
    try {
      response = await Promise.race([
        fetchImpl(url, {
          headers,
          redirect,
          signal: controller.signal,
        }),
        race.promise,
      ]);
      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        if (!isRetryableHttpStatus(response.status) || attempt + 1 >= attempts) {
          const err = new Error(`Download failed with status ${response.status}`);
          err.nonRetryable = !isRetryableHttpStatus(response.status);
          throw err;
        }
        throw new Error(`Download failed with status ${response.status}`);
      }
      const bytes = Buffer.from(await Promise.race([response.arrayBuffer(), race.promise]));
      if (bytes.length > maxBytes) {
        const oversize = new Error('Downloaded payload exceeds maximum size');
        oversize.nonRetryable = true;
        throw oversize;
      }
      if (verifyBytes) {
        try {
          verifyBytes(bytes);
        } catch (verifyError) {
          verifyError.nonRetryable = true;
          throw verifyError;
        }
      }
      writeFileSync(tempPath, bytes, { flag: 'wx', mode: 0o600 });
      renameSync(tempPath, destinationPath);
      return bytes;
    } catch (error) {
      await response?.body?.cancel?.().catch(() => {});
      rmSync(tempPath, { force: true });
      if (
        error?.nonRetryable ||
        (!isRetryableFetchError(error) &&
          !(error instanceof Error && /status (?:429|502|503|504)\b/u.test(error.message))) ||
        attempt + 1 >= attempts
      ) {
        throw error;
      }
    } finally {
      clearTimeout(timer);
      race.cleanup();
      rmSync(tempPath, { force: true });
    }
    await sleepAsync(baseDelayMs * 2 ** attempt);
  }
  throw Error('Download retries exhausted');
}

/** Hex SHA-256 identity for retained bytes and manifests. */
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** Canonical JSON preserves array order and sorts object keys; absent optional values stay absent. */
export function canonical(value) {
  function sort(v) {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .filter((k) => v[k] !== undefined)
          .map((k) => [k, sort(v[k])])
      );
    return v;
  }
  return JSON.stringify(sort(value));
}
const secretKey =
  /^(authorization|cookie|password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|headerValue|capabilityCredential|inferenceCredential)$/i;

/** Retain authority-bearing objects while redacting scalar credential leaves and text. */
export function redact(value, secrets = []) {
  if (typeof value === 'string') {
    for (const secret of secrets) if (secret) value = value.split(secret).join('[redacted]');
    return (
      value
        .replace(CREDENTIAL_PATTERN, '[redacted]')
        // Literal presentation masking is intentionally broader than known-form detection.
        .replace(
          /(?:Bearer\s+[A-Za-z0-9._~+/-]{8,}=*|[a-z]+:\/\/[^\s/@]+:[^\s/@]+@)/gi,
          '[redacted]'
        )
        .replace(
          /((?:password|api[_-]?key|access[_-]?token|client_secret)\s*[:=]\s*)["']?[^\s,;"'}]+["']?/gi,
          '$1[redacted]'
        )
    );
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        secretKey.test(k) && typeof v === 'string'
          ? '[redacted]'
          : /^(env|environment|headers)$/i.test(k) && v && typeof v === 'object'
            ? Object.fromEntries(Object.keys(v).map((n) => [n, '[redacted]']))
            : redact(v, secrets),
      ])
    );
  return value;
}
/** Refuse authority inputs that would need redaction rather than silently changing them. */
export function noSecrets(value) {
  if (JSON.stringify(redact(value)) !== JSON.stringify(value))
    throw Error('Secret-shaped input refused');
}
/** Decode retained JSON without transport, interpretation or recovery. */
export async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}
/** Write private redacted bytes exclusively unless the same owner updates its projection. */
export async function save(file, value, secrets = [], exclusive = true) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, `${JSON.stringify(redact(value, secrets), null, 2)}\n`, {
    flag: exclusive ? 'wx' : 'w',
    mode: 0o600,
  });
}

/** Open the credential through a non-following descriptor; never copy it to evidence. */
export async function credential(file) {
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const s = await h.stat();
    if (!s.isFile() || (s.mode & 0o777) !== 0o600)
      throw Error('Credential file must be regular mode 0600');
    const v = (await h.readFile('utf8')).trim();
    if (!v) throw Error('Empty credential');
    return v;
  } finally {
    await h.close();
  }
}
/** Capture child output without a shell, including timeout and process exit. */
export function execute(executable, args, { input, cwd, env, timeout = 300000 } = {}) {
  return new Promise((resolve, reject) => {
    const c = spawn(executable, args, {
      cwd,
      env: env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '',
      stderr = '',
      timedOut = false;
    c.stdout.setEncoding('utf8');
    c.stderr.setEncoding('utf8');
    c.stdout.on('data', (v) => {
      stdout += v;
    });
    c.stderr.on('data', (v) => {
      stderr += v;
    });
    c.on('error', reject);
    const timer = setTimeout(() => {
      timedOut = true;
      c.kill('SIGKILL');
    }, timeout);
    c.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      resolve({ exitCode, signal, timedOut, stdout, stderr });
    });
    c.stdin.on('error', () => {});
    c.stdin.end(input);
  });
}
/** Create an exclusive receipt before an effect so ambiguity or crashes cannot replay it. */
export async function once(dir, name, input, effect, secrets = []) {
  noSecrets(input);
  const requestId = input.requestId ?? randomUUID();
  await save(path.join(dir, `${name}-intent.json`), {
    input,
    requestId,
    startedAt: new Date().toISOString(),
  });
  try {
    const result = await effect();
    await save(path.join(dir, `${name}-result.json`), result, secrets);
    return result;
  } catch (e) {
    await save(
      path.join(dir, `${name}-ambiguous.json`),
      { status: 'inspection-required', error: String(e) },
      secrets
    );
    throw e;
  }
}
/** Fail final retention if any saved bytes still contain a known or shaped credential. */
export async function scan(dir, secrets = []) {
  for (const file of await files(dir)) {
    const raw = await fs.readFile(path.join(dir, file), 'utf8');
    if (redact(raw, secrets) !== raw) throw Error(`Credential-shaped output in ${file}`);
  }
}
/** Enumerate retained evidence deterministically, refusing symlinks in new bundles. */
export async function files(dir) {
  const result = [];
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (item.isSymbolicLink()) throw Error('Evidence symlink refused');
    const f = path.join(dir, item.name);
    if (item.isDirectory())
      for (const child of await files(f)) result.push(`${item.name}/${child}`);
    else if (item.isFile()) result.push(item.name);
    else throw Error('Non-regular evidence refused');
  }
  return result.sort();
}
