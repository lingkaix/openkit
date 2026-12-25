import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function readRepoFile(relativePath) {
  return readFileSync(resolve(repoRoot, relativePath), 'utf8');
}

function parseInteger(raw, label) {
  const value = Number(raw.replaceAll('_', ''));
  assert.ok(Number.isSafeInteger(value) && value > 0, `expected positive integer for ${label}`);
  return value;
}

function parseTsMsConstantFromSource(source, relativePath, name) {
  const pattern = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*([0-9_]+)\\s*;`, 'u');
  const match = pattern.exec(source);
  assert.ok(match, `missing TypeScript constant ${name} in ${relativePath}`);
  return parseInteger(match[1], `${relativePath}:${name}`);
}

function parseTsMsConstant(relativePath, name) {
  return parseTsMsConstantFromSource(readRepoFile(relativePath), relativePath, name);
}

function parseRustDurationMs(relativePath, name) {
  const source = readRepoFile(relativePath);
  const pattern = new RegExp(
    `(?:pub(?:\\([^)]*\\))?\\s+)?const\\s+${name}\\s*:\\s*(?:std::time::)?Duration\\s*=\\s*(?:std::time::)?Duration::from_(secs|millis)\\(([0-9_]+)\\)\\s*;`,
    'u'
  );
  const match = pattern.exec(source);
  assert.ok(match, `missing Rust Duration constant ${name} in ${relativePath}`);
  const amount = parseInteger(match[2], `${relativePath}:${name}`);
  return match[1] === 'secs' ? amount * 1_000 : amount;
}

function parseRustU64Ms(relativePath, name) {
  const source = readRepoFile(relativePath);
  const pattern = new RegExp(
    `(?:pub(?:\\([^)]*\\))?\\s+)?const\\s+${name}\\s*:\\s*u64\\s*=\\s*([0-9_]+)\\s*;`,
    'u'
  );
  const match = pattern.exec(source);
  assert.ok(match, `missing Rust u64 constant ${name} in ${relativePath}`);
  return parseInteger(match[1], `${relativePath}:${name}`);
}

function readSharedAdmissionBudgetMs() {
  return parseTsMsConstant(
    'apps/nanocore/src/auth/nanohost-transport-admission.ts',
    'ADMISSION_STORAGE_TIMEOUT_MS'
  );
}

function readSharedReadinessBudgetMs() {
  return parseTsMsConstant(
    'apps/nanocore/src/runtime/nanohost-transport-readiness.ts',
    'READINESS_TIMEOUT_MS'
  );
}

function parseRustDockerfileMaxBytes(relativePath) {
  const source = readRepoFile(relativePath);
  const match = /\*dockerfile_byte_length\s*>\s*([0-9_]+)/u.exec(source);
  assert.ok(match, `missing dockerfile_byte_length upper bound in ${relativePath}`);
  return parseInteger(match[1], `${relativePath}:dockerfile_byte_length`);
}

function readActualLimits() {
  const contract = JSON.parse(readRepoFile('docs/core/nanohost-object-contract.json'));
  return {
    protocolDockerfileBlobMaxBytes: parseTsMsConstant(
      'packages/protocol/src/common/host-limits.ts',
      'HOST_OBJECT_BLOB_MAX_BYTES'
    ),
    hostDockerfileBlobMaxBytes: parseRustDockerfileMaxBytes(
      'apps/nanohost/src/contract/object_contract.rs'
    ),
    hostLeaseTtlMs: parseTsMsConstant(
      'apps/nanocore/src/runtime/nanohost-transport-readiness.ts',
      'DEFAULT_HOST_LEASE_TTL_MS'
    ),
    exchangeIntervalMs: parseRustU64Ms(
      'apps/nanohost/src/contract/object_contract.rs',
      'EXCHANGE_INTERVAL_MS'
    ),
    coreAnswerLimitMs: parseRustDurationMs(
      'apps/nanohost/src/session/nanocore_session.rs',
      'CORE_ANSWER_LIMIT'
    ),
    outerReconnectDelayMs: parseRustDurationMs(
      'apps/nanohost/src/contract/shared_values.rs',
      'OUTER_SESSION_RECONNECT_DELAY'
    ),
    admissionStorageTimeoutMs: readSharedAdmissionBudgetMs(),
    predecessorAnswerLimitMs: parseTsMsConstant(
      'apps/nanocore/src/auth/nanohost-physical-connections.ts',
      'ANSWER_LIMIT_MS'
    ),
    exchangeWriteTimeoutMs: parseTsMsConstant(
      'apps/nanocore/src/runtime/nanohost-object-exchange.ts',
      'EXCHANGE_WRITE_TIMEOUT_MS'
    ),
    readinessTimeoutMs: readSharedReadinessBudgetMs(),
    startupReadinessHardLimitMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/fault.rs',
      'STARTUP_READINESS_HARD_LIMIT'
    ),
    rebuildHardLimitMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/epoch_evidence.rs',
      'REBUILD_HARD_LIMIT'
    ),
    gatewayHealthIntervalMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/fault.rs',
      'GATEWAY_HEALTH_INTERVAL'
    ),
    gatewayHealthTimeoutMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/fault.rs',
      'GATEWAY_HEALTH_TIMEOUT'
    ),
    gatewayHealthIdleFenceMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/fault.rs',
      'GATEWAY_HEALTH_IDLE_FENCE_LIMIT'
    ),
    gatewayHealthActiveFenceMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/fault.rs',
      'GATEWAY_HEALTH_ACTIVE_FENCE_LIMIT'
    ),
    contractDeadlinesMs: contract.deadlinesMs,
    hostDeadlinesMs: {
      'sandbox.run': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_SANDBOX_RUN_MS'
      ),
      'sandbox.release': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_SANDBOX_RELEASE_MS'
      ),
      'storage.inspect': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_STORAGE_INSPECT_MS'
      ),
      'storage.purge': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_STORAGE_PURGE_MS'
      ),
      'transfer.import': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_TRANSFER_IMPORT_MS'
      ),
      'transfer.export': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_TRANSFER_EXPORT_MS'
      ),
      'transfer.collect': parseRustU64Ms(
        'apps/nanohost/src/contract/object_contract.rs',
        'DEADLINE_TRANSFER_COLLECT_MS'
      ),
    },
  };
}

/**
 * Checks every cross-tree NanoHost/NanoCore time-limit relation and multi-step sum.
 * Single-side contract equalities already covered in `apps/nanocore` and `apps/nanohost` stay with their owners.
 */
function checkNanoHostCoreTimeLimits(limits) {
  // 1. Silent exchange + reconnect delay + one silent setup step vs Core Host lease (replaces core_connection_loss_tests.rs).
  const longestSilentReconnectMs =
    limits.exchangeIntervalMs +
    limits.coreAnswerLimitMs +
    limits.outerReconnectDelayMs +
    limits.coreAnswerLimitMs;
  assert.ok(
    longestSilentReconnectMs < limits.hostLeaseTtlMs,
    `reconnect-lease-budget: silent exchange + reconnect + silent step (${longestSilentReconnectMs} ms) must stay below DEFAULT_HOST_LEASE_TTL_MS (${limits.hostLeaseTtlMs} ms); otherwise Core declares a live Host lost and ends every running Worker Turn after one silent network drop.`
  );

  // 2. Admission storage steps + predecessor ping vs Host answer limit.
  const admissionBudgetMs = limits.admissionStorageTimeoutMs + limits.predecessorAnswerLimitMs;
  assert.ok(
    admissionBudgetMs < limits.coreAnswerLimitMs,
    `admission-answer-budget: admission storage + predecessor check (${admissionBudgetMs} ms) must stay below CORE_ANSWER_LIMIT (${limits.coreAnswerLimitMs} ms); otherwise a slow disk makes the Host drop its own connecting session in a loop until Core drops its lease and stops running Workers.`
  );

  // 3. Object-exchange storage write timeout vs Host answer limit.
  assert.ok(
    limits.exchangeWriteTimeoutMs < limits.coreAnswerLimitMs,
    `exchange-write-budget: EXCHANGE_WRITE_TIMEOUT_MS (${limits.exchangeWriteTimeoutMs} ms) must stay below CORE_ANSWER_LIMIT (${limits.coreAnswerLimitMs} ms); otherwise the Host drops a live session while Core is still committing its exchange answer, causing reconnect churn and stalled work.`
  );

  // 4. Shared readiness request budget (ready write + durable verification read) vs Host answer limit.
  assert.ok(
    limits.readinessTimeoutMs < limits.coreAnswerLimitMs,
    `readiness-answer-budget: READINESS_TIMEOUT_MS (${limits.readinessTimeoutMs} ms) must stay below CORE_ANSWER_LIMIT (${limits.coreAnswerLimitMs} ms); otherwise a slow disk makes the Host abandon its connecting session before Ready settles, delaying or losing Worker Turns.`
  );

  // 5. Startup readiness hard bound vs Epoch rebuild hard bound (no existing test covers this pair).
  assert.ok(
    limits.startupReadinessHardLimitMs <= limits.rebuildHardLimitMs,
    `startup-rebuild-budget: STARTUP_READINESS_HARD_LIMIT (${limits.startupReadinessHardLimitMs} ms) must not exceed REBUILD_HARD_LIMIT (${limits.rebuildHardLimitMs} ms); otherwise a slow boot exceeds the Host rebuild recovery limit before startup itself times out.`
  );

  // 6. Gateway health-watch bounds fit each other and the Sandbox create deadline.
  assert.ok(
    limits.gatewayHealthTimeoutMs < limits.gatewayHealthIntervalMs,
    `gateway-health-probe-budget: GATEWAY_HEALTH_TIMEOUT (${limits.gatewayHealthTimeoutMs} ms) must stay below GATEWAY_HEALTH_INTERVAL (${limits.gatewayHealthIntervalMs} ms); otherwise one slow health check overlaps the next.`
  );
  assert.ok(
    limits.gatewayHealthIntervalMs * 2 < limits.gatewayHealthIdleFenceMs,
    `gateway-health-suspicion-budget: two health intervals (${limits.gatewayHealthIntervalMs * 2} ms) must stay below GATEWAY_HEALTH_IDLE_FENCE_LIMIT (${limits.gatewayHealthIdleFenceMs} ms); otherwise suspicion cannot engage before an idle fence.`
  );
  assert.ok(
    limits.gatewayHealthIdleFenceMs < limits.gatewayHealthActiveFenceMs,
    `gateway-health-active-budget: GATEWAY_HEALTH_IDLE_FENCE_LIMIT (${limits.gatewayHealthIdleFenceMs} ms) must stay below GATEWAY_HEALTH_ACTIVE_FENCE_LIMIT (${limits.gatewayHealthActiveFenceMs} ms); otherwise running Workers and image writes get no extra tolerance over an idle Host.`
  );
  assert.ok(
    limits.gatewayHealthActiveFenceMs <= limits.contractDeadlinesMs['sandbox.run'],
    `gateway-health-create-budget: GATEWAY_HEALTH_ACTIVE_FENCE_LIMIT (${limits.gatewayHealthActiveFenceMs} ms) must not exceed sandbox.run (${limits.contractDeadlinesMs['sandbox.run']} ms); otherwise a permanently silent Gateway outlives the Sandbox creation deadline.`
  );

  // 7. Remaining Host class deadlines not checked in apps/nanohost/src/exec_core/kernel.rs against the shared contract.
  for (const [operation, hostMs] of Object.entries(limits.hostDeadlinesMs)) {
    const contractMs = limits.contractDeadlinesMs[operation];
    assert.equal(
      hostMs,
      contractMs,
      `class-deadline-drift(${operation}): Host compiled deadline (${hostMs} ms) must equal docs/core/nanohost-object-contract.json (${contractMs} ms); otherwise Core and the Host disagree on when a stalled ${operation} times out, leaving a person's Turn stuck or ended early.`
    );
  }

  // 8. Core/App-API build-input Dockerfile ceiling matches NanoHost object_contract.rs (dockerfile-limit-1225).
  assert.equal(
    limits.protocolDockerfileBlobMaxBytes,
    limits.hostDockerfileBlobMaxBytes,
    `dockerfile-blob-limit-drift: @openkit/protocol HOST_OBJECT_BLOB_MAX_BYTES (${limits.protocolDockerfileBlobMaxBytes}) must equal apps/nanohost/src/contract/object_contract.rs dockerfile_byte_length ceiling (${limits.hostDockerfileBlobMaxBytes}); otherwise worker-environment.prepare accepts inline Dockerfiles that Core storage or NanoHost refuses later.`
  );
}

test('NanoHost and NanoCore time limits fit each other across the two trees', () => {
  checkNanoHostCoreTimeLimits(readActualLimits());
});

test('NanoHost/NanoCore time-limit check goes red for every perturbed relation and missing constant', () => {
  const baseline = readActualLimits();
  checkNanoHostCoreTimeLimits(baseline);

  assert.throws(
    () => parseTsMsConstantFromSource('', 'fixture.ts', 'READINESS_TIMEOUT_MS'),
    /missing TypeScript constant READINESS_TIMEOUT_MS/u
  );

  // Same perturbation as the replaced Rust check: raising CORE_ANSWER_LIMIT past half the remaining lease window.
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...baseline, coreAnswerLimitMs: 28_000 }),
    /reconnect-lease-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...baseline, exchangeIntervalMs: 20_000 }),
    /reconnect-lease-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...baseline, admissionStorageTimeoutMs: 18_000 }),
    /admission-answer-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...baseline, exchangeWriteTimeoutMs: 20_000 }),
    /exchange-write-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...baseline, readinessTimeoutMs: 20_000 }),
    /readiness-answer-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        startupReadinessHardLimitMs: baseline.rebuildHardLimitMs + 1_000,
      }),
    /startup-rebuild-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        gatewayHealthTimeoutMs: baseline.gatewayHealthIntervalMs,
      }),
    /gateway-health-probe-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        gatewayHealthIdleFenceMs: baseline.gatewayHealthIntervalMs * 2,
      }),
    /gateway-health-suspicion-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        gatewayHealthActiveFenceMs: baseline.gatewayHealthIdleFenceMs,
      }),
    /gateway-health-active-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        gatewayHealthActiveFenceMs: baseline.contractDeadlinesMs['sandbox.run'] + 1_000,
      }),
    /gateway-health-create-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        hostDeadlinesMs: { ...baseline.hostDeadlinesMs, 'sandbox.release': 999_000 },
      }),
    /class-deadline-drift\(sandbox\.release\)/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...baseline,
        protocolDockerfileBlobMaxBytes: baseline.hostDockerfileBlobMaxBytes + 1,
      }),
    /dockerfile-blob-limit-drift/u
  );
});
