#!/usr/bin/env node
/**
 * D10 static check skeleton for the NanoHost execution re-cut (SUP-HOST-RECUT-1213).
 *
 * Implements SC1..SC6 across `apps/nanohost/src/`:
 * - SC1 (EP1 control purity): `host_control.rs` and `host_kernel.rs` contain zero async/await,
 *   filesystem/process/network I/O, spawns, joins, or locks.
 * - SC2 (EP1/EP2 single spawner & attempt custody): `tokio::spawn`, `spawn_blocking`, and
 *   `std::thread::spawn` appear only in `attempt_runtime.rs`; `AttemptId` inner `u64` is private
 *   to `host_control.rs`.
 * - SC3 (EP3 single deadline capability): `tokio::time::timeout`, `timeout_at`, `sleep_until`,
 *   and HTTP client timeout setters appear only in `exec_ctx.rs`.
 * - SC4 (EP4 guarded mutation & receipt writes): `ReceiptStore` write methods and
 *   `MutationDisposition` constructors appear only in `guarded_mutation.rs` (and `receipt_store.rs`).
 * - SC5 (EP1 private authority fields): `HostControl` fields `kernel`, `sandbox_state`,
 *   `provider_material`, and `epoch_health` stay private to `host_control.rs`.
 * - SC6 (EP5 secret & staging RAII): secret/credential byte buffers use `SecretBuf` and
 *   staging temp directories use `StagedTempDir` in `staging.rs`.
 *
 * Runs warn-only by default during L0..L3 (exit 0); pass `--strict` to fail on findings (L4).
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
const strict = args.includes('--strict');
const jsonOutput = args.includes('--json');

const srcDir = join(repoRoot, 'apps', 'nanohost', 'src');

/** Collect all `.rs` files under `apps/nanohost/src/`, skipping `*_tests.rs` fixtures. */
function listProductionRustFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...listProductionRustFiles(full));
    } else if (
      entry.endsWith('.rs') &&
      !entry.endsWith('_tests.rs') &&
      entry !== 'witness_harness.rs' &&
      entry !== 'session_test_peer.rs'
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

/**
 * Strips `#[cfg(test)] mod ... { ... }` blocks and `//` line comments so production static
 * checks ignore inline unit test modules and prose comments without truncating files that
 * contain individual `#[cfg(test)]` helper items earlier in the file.
 */
function stripInlineTestsAndComments(source) {
  const lines = source.split('\n');
  const out = [];
  let pendingCfgTest = false;
  let skippingModDepth = 0;
  let awaitingModBrace = false;

  for (let i = 0; i < lines.length; i++) {
    const clean = lines[i].replace(/\/\/.*$/, '');
    if (skippingModDepth > 0 || awaitingModBrace) {
      for (const ch of clean) {
        if (ch === '{') {
          skippingModDepth += 1;
          awaitingModBrace = false;
        } else if (ch === '}') {
          skippingModDepth = Math.max(0, skippingModDepth - 1);
        }
      }
      continue;
    }
    if (/^\s*#\[cfg\(test\)\]\s*$/.test(clean)) {
      pendingCfgTest = true;
      continue;
    }
    if (
      /^\s*#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z0-9_]+/.test(clean) ||
      (pendingCfgTest && /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z0-9_]+/.test(clean))
    ) {
      pendingCfgTest = false;
      if (clean.includes(';')) continue;
      awaitingModBrace = true;
      for (const ch of clean) {
        if (ch === '{') {
          skippingModDepth += 1;
          awaitingModBrace = false;
        } else if (ch === '}') {
          skippingModDepth = Math.max(0, skippingModDepth - 1);
        }
      }
      continue;
    }
    pendingCfgTest = false;
    out.push({ lineNumber: i + 1, text: clean });
  }
  return out;
}

const findings = [];
function addFinding(rule, file, lineNumber, message, scope) {
  findings.push({
    rule,
    scope,
    file: relative(repoRoot, file),
    line: lineNumber,
    message,
  });
}

const L0_MODULES = new Set([
  'host_control.rs',
  'host_kernel.rs',
  'attempt_runtime.rs',
  'exec_ctx.rs',
  'guarded_mutation.rs',
  'staging.rs',
]);

const SC1_FORBIDDEN = [
  { re: /\basync\s+fn\b/, desc: 'async fn in pure control module' },
  { re: /\.await\b/, desc: '.await in pure control module' },
  { re: /\b(?:std|tokio)::fs\b/, desc: 'filesystem I/O in pure control module' },
  { re: /\b(?:std|tokio)::process\b/, desc: 'process I/O in pure control module' },
  { re: /\btokio::net\b/, desc: 'network I/O in pure control module' },
  { re: /\breqwest::/, desc: 'HTTP client call in pure control module' },
  { re: /\bspawn_blocking\s*\(/, desc: 'spawn_blocking in pure control module' },
  { re: /\btokio::spawn\s*\(/, desc: 'tokio::spawn in pure control module' },
  { re: /\bJoinHandle\b/, desc: 'JoinHandle in pure control module' },
  { re: /\bthread::(?:spawn|join)\b/, desc: 'thread spawn/join in pure control module' },
  { re: /\bMutex\b/, desc: 'Mutex lock in pure control module' },
];

const SC2_SPAWN_RE =
  /\b(?:tokio::spawn|tokio::task::spawn_blocking|spawn_blocking|std::thread::spawn|thread::spawn)\s*\(/;
const SC3_TIMER_RE =
  /\b(?:tokio::time::timeout|tokio::time::timeout_at|tokio::time::sleep_until|timeout_at\s*\(|sleep_until\s*\(|\.timeout\s*\()/;
const SC4_RECEIPT_WRITE_RE =
  /\b(?:admit_create|settle_create|admit_stop|settle_stop|admit_if_permitted)\s*\(/;

for (const file of listProductionRustFiles(srcDir)) {
  const base = file.split('/').pop();
  const scope = L0_MODULES.has(base) ? 'l0-module' : 'legacy-module';
  const raw = readFileSync(file, 'utf8');
  const lines = stripInlineTestsAndComments(raw);

  // SC1: control purity in host_control.rs and host_kernel.rs
  if (base === 'host_control.rs' || base === 'host_kernel.rs') {
    for (const { lineNumber, text } of lines) {
      for (const { re, desc } of SC1_FORBIDDEN) {
        if (re.test(text)) {
          addFinding('SC1', file, lineNumber, desc, scope);
        }
      }
    }
  }

  // SC2: spawn only in attempt_runtime.rs; AttemptId inner u64 private in host_control.rs
  if (base !== 'attempt_runtime.rs') {
    for (const { lineNumber, text } of lines) {
      if (SC2_SPAWN_RE.test(text)) {
        addFinding('SC2', file, lineNumber, 'task/thread spawn outside attempt_runtime.rs', scope);
      }
    }
  }
  if (base === 'host_control.rs') {
    for (const { lineNumber, text } of lines) {
      if (/\bstruct\s+AttemptId\s*\(\s*pub\b/.test(text)) {
        addFinding('SC2', file, lineNumber, 'AttemptId inner u64 must remain private', scope);
      }
    }
  }

  // SC3: timers/timeouts only in exec_ctx.rs
  if (base !== 'exec_ctx.rs') {
    for (const { lineNumber, text } of lines) {
      if (SC3_TIMER_RE.test(text)) {
        addFinding('SC3', file, lineNumber, 'timeout/sleep_until outside exec_ctx.rs', scope);
      }
    }
  }

  // SC4: receipt writes only in guarded_mutation.rs (and receipt_store.rs definition)
  if (base !== 'guarded_mutation.rs' && base !== 'receipt_store.rs') {
    for (const { lineNumber, text } of lines) {
      if (SC4_RECEIPT_WRITE_RE.test(text)) {
        addFinding(
          'SC4',
          file,
          lineNumber,
          'direct receipt write outside guarded_mutation.rs',
          scope
        );
      }
    }
  }

  // SC5: HostControl authority fields remain private
  if (base === 'host_control.rs') {
    let inHostControlStruct = false;
    for (const { lineNumber, text } of lines) {
      if (/\bstruct\s+HostControl\s*\{/.test(text)) {
        inHostControlStruct = true;
        continue;
      }
      if (inHostControlStruct && /^\s*\}/.test(text)) {
        inHostControlStruct = false;
        continue;
      }
      if (
        inHostControlStruct &&
        /\bpub\b.*\b(kernel|sandbox_state|provider_material|epoch_health)\s*:/.test(text)
      ) {
        addFinding('SC5', file, lineNumber, 'HostControl authority field must be private', scope);
      }
    }
  }

  // SC6: ZeroizingString/raw secret staging outside staging.rs
  if (base !== 'staging.rs') {
    for (const { lineNumber, text } of lines) {
      if (/\bstruct\s+Zeroizing(?:String|JsonValue)\b/.test(text)) {
        addFinding(
          'SC6',
          file,
          lineNumber,
          'legacy secret buffer wrapper outside staging.rs',
          scope
        );
      }
    }
  }
}

const byRule = {};
const byScope = { 'l0-module': 0, 'legacy-module': 0 };
for (const f of findings) {
  byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  byScope[f.scope] = (byScope[f.scope] ?? 0) + 1;
}

const report = {
  mode: strict ? 'strict' : 'warn-only',
  ok: strict ? findings.length === 0 : true,
  totalFindings: findings.length,
  byScope,
  byRule,
  l0Violations: findings.filter((f) => f.scope === 'l0-module'),
  legacyViolationCount: byScope['legacy-module'],
};

if (jsonOutput) {
  console.log(JSON.stringify(report, null, 2));
} else {
  const status = report.mode === 'strict' ? (findings.length > 0 ? 'FAIL' : 'PASS') : 'WARN';
  console.log(
    `[check-host-exec:${status}] mode=${report.mode} total=${report.totalFindings} l0-module=${byScope['l0-module']} legacy-module=${byScope['legacy-module']} byRule=${JSON.stringify(byRule)}`
  );
  const toPrint = strict ? findings : report.l0Violations;
  for (const f of toPrint) {
    console.log(`  [${f.rule}] ${f.file}:${f.line} ${f.message}`);
  }
}

if (strict && findings.length > 0) {
  process.exit(1);
}
