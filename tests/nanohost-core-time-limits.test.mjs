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

function parseTsMsConstant(relativePath, name) {
  const source = readRepoFile(relativePath);
  const pattern = new RegExp(`(?:export\\s+)?const\\s+${name}\\s*=\\s*([0-9_]+)\\s*;`, 'u');
  const match = pattern.exec(source);
  assert.ok(match, `missing TypeScript constant ${name} in ${relativePath}`);
  return parseInteger(match[1], `${relativePath}:${name}`);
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

function parseAdmissionStorageBudgetMs(relativePath) {
  const source = readRepoFile(relativePath);
  const sharedMatch =
    /(?:export\s+)?const\s+ADMISSION_STORAGE_TIMEOUT_MS\s*=\s*([0-9_]+)\s*;/u.exec(source);
  if (sharedMatch) {
    assert.match(
      source,
      /deadlineFromTimeoutMs\(ADMISSION_STORAGE_TIMEOUT_MS\)/u,
      `${relativePath}: ADMISSION_STORAGE_TIMEOUT_MS must bind one shared deadline across admission steps`
    );
    return parseInteger(sharedMatch[1], `${relativePath}:ADMISSION_STORAGE_TIMEOUT_MS`);
  }
  const perReadMatch = /(?:export\s+)?const\s+ADMISSION_READ_TIMEOUT_MS\s*=\s*([0-9_]+)\s*;/u.exec(
    source
  );
  assert.ok(
    perReadMatch,
    `missing ADMISSION_STORAGE_TIMEOUT_MS or ADMISSION_READ_TIMEOUT_MS in ${relativePath}`
  );
  const perReadMs = parseInteger(perReadMatch[1], `${relativePath}:ADMISSION_READ_TIMEOUT_MS`);
  // Separate verify + readCurrent timers stack sequentially before Core answers the Host.
  return perReadMs * 2;
}

function parseReadinessVerifyReadTimeoutMs(relativePath) {
  const source = readRepoFile(relativePath);
  const named = /(?:export\s+)?const\s+READINESS_VERIFY_READ_TIMEOUT_MS\s*=\s*([0-9_]+)\s*;/u.exec(
    source
  );
  if (named) return parseInteger(named[1], `${relativePath}:READINESS_VERIFY_READ_TIMEOUT_MS`);
  const inline = /readNanoHostRuntimeTargetOffMain\([\s\S]*?timeoutMs:\s*([0-9_]+)/u.exec(source);
  assert.ok(inline, `missing readiness verify read timeout in ${relativePath}`);
  return parseInteger(inline[1], `${relativePath}:readNanoHostRuntimeTargetOffMain.timeoutMs`);
}

function readActualLimits() {
  const contract = JSON.parse(readRepoFile('docs/core/nanohost-object-contract.json'));
  return {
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
    admissionStorageTimeoutMs: parseAdmissionStorageBudgetMs(
      'apps/nanocore/src/auth/nanohost-transport-admission.ts'
    ),
    predecessorAnswerLimitMs: parseTsMsConstant(
      'apps/nanocore/src/auth/nanohost-physical-connections.ts',
      'ANSWER_LIMIT_MS'
    ),
    exchangeWriteTimeoutMs: parseTsMsConstant(
      'apps/nanocore/src/runtime/nanohost-object-exchange.ts',
      'EXCHANGE_WRITE_TIMEOUT_MS'
    ),
    readinessVerifyReadTimeoutMs: parseReadinessVerifyReadTimeoutMs(
      'apps/nanocore/src/runtime/nanohost-transport-readiness.ts'
    ),
    startupReadinessHardLimitMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/fault.rs',
      'STARTUP_READINESS_HARD_LIMIT'
    ),
    rebuildHardLimitMs: parseRustDurationMs(
      'apps/nanohost/src/epoch_runtime/epoch_evidence.rs',
      'REBUILD_HARD_LIMIT'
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

  // 4. Readiness durable verification read timeout vs Host answer limit.
  assert.ok(
    limits.readinessVerifyReadTimeoutMs < limits.coreAnswerLimitMs,
    `readiness-read-budget: READINESS_VERIFY_READ_TIMEOUT_MS (${limits.readinessVerifyReadTimeoutMs} ms) must stay below CORE_ANSWER_LIMIT (${limits.coreAnswerLimitMs} ms); otherwise a slow disk makes the Host abandon its connecting session before Ready settles, delaying or losing Worker Turns.`
  );

  // 5. Startup readiness hard bound vs Epoch rebuild hard bound (no existing test covers this pair).
  assert.ok(
    limits.startupReadinessHardLimitMs <= limits.rebuildHardLimitMs,
    `startup-rebuild-budget: STARTUP_READINESS_HARD_LIMIT (${limits.startupReadinessHardLimitMs} ms) must not exceed REBUILD_HARD_LIMIT (${limits.rebuildHardLimitMs} ms); otherwise a slow boot exceeds the Host rebuild recovery limit before startup itself times out.`
  );

  // 6. Remaining Host class deadlines not checked in apps/nanohost/src/exec_core/kernel.rs against the shared contract.
  for (const [operation, hostMs] of Object.entries(limits.hostDeadlinesMs)) {
    const contractMs = limits.contractDeadlinesMs[operation];
    assert.equal(
      hostMs,
      contractMs,
      `class-deadline-drift(${operation}): Host compiled deadline (${hostMs} ms) must equal docs/core/nanohost-object-contract.json (${contractMs} ms); otherwise Core and the Host disagree on when a stalled ${operation} times out, leaving a person's Turn stuck or ended early.`
    );
  }
}

test('NanoHost and NanoCore time limits fit each other across the two trees', () => {
  checkNanoHostCoreTimeLimits(readActualLimits());
});

test('NanoHost/NanoCore time-limit check goes red for every perturbed relation', () => {
  const baseline = readActualLimits();
  const validBaseline = {
    ...baseline,
    admissionStorageTimeoutMs: Math.min(
      baseline.admissionStorageTimeoutMs,
      baseline.coreAnswerLimitMs - baseline.predecessorAnswerLimitMs - 1_000
    ),
  };
  checkNanoHostCoreTimeLimits(validBaseline);

  // Same perturbation as the replaced Rust check: raising CORE_ANSWER_LIMIT past half the remaining lease window.
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...validBaseline, coreAnswerLimitMs: 28_000 }),
    /reconnect-lease-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...validBaseline, exchangeIntervalMs: 20_000 }),
    /reconnect-lease-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...validBaseline, admissionStorageTimeoutMs: 18_000 }),
    /admission-answer-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...validBaseline, exchangeWriteTimeoutMs: 20_000 }),
    /exchange-write-budget/u
  );
  assert.throws(
    () => checkNanoHostCoreTimeLimits({ ...validBaseline, readinessVerifyReadTimeoutMs: 20_000 }),
    /readiness-read-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...validBaseline,
        startupReadinessHardLimitMs: validBaseline.rebuildHardLimitMs + 1_000,
      }),
    /startup-rebuild-budget/u
  );
  assert.throws(
    () =>
      checkNanoHostCoreTimeLimits({
        ...validBaseline,
        hostDeadlinesMs: { ...validBaseline.hostDeadlinesMs, 'sandbox.release': 999_000 },
      }),
    /class-deadline-drift\(sandbox\.release\)/u
  );
});
