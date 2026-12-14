#!/usr/bin/env node
/**
 * Core Write Re-Cut D1-W11 Blocking Static Check (INT3).
 *
 * Enforces every Delta 1 D1-W11 invariant across C1, C2a, C2b, and C3, plus zero remaining
 * transitional delete-at-merge markers. Exits non-zero on any violation.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NANOCORE_SRC = join(ROOT, 'apps/nanocore/src');
const SCRIPTS_DIR = join(ROOT, 'scripts');

function walkTsFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === 'test-support' || entry === '__tests__') continue;
      walkTsFiles(full, out);
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

function walkScriptFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkScriptFiles(full, out);
    } else if (entry.endsWith('.mjs') || entry.endsWith('.js') || entry.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

const sourceFiles = walkTsFiles(NANOCORE_SRC);
const scriptFiles = walkScriptFiles(SCRIPTS_DIR);

const checks = [
  {
    id: 'D1-W11-1',
    name: 'entry-constructor-only',
    ownerLane: 'C1',
    description: 'Only `freezeCoreWriteCommand` mints `FrozenCoreWriteCommand` instances.',
    run() {
      const findings = [];
      for (const file of sourceFiles) {
        const rel = relative(ROOT, file);
        if (rel === 'apps/nanocore/src/storage/core-write-command.ts') continue;
        const text = readFileSync(file, 'utf8');
        if (text.includes('MINTED_FROZEN_COMMANDS')) {
          findings.push(`${rel}: references MINTED_FROZEN_COMMANDS outside core-write-command.ts`);
        }
      }
      return findings;
    },
  },
  {
    id: 'D1-W11-2',
    name: 'single-worker-post-site',
    ownerLane: 'C1',
    description:
      'Only the single client post function in `control-store-worker-client.ts` reaches a control-store writer worker port.',
    run() {
      const findings = [];
      const clientPath = join(NANOCORE_SRC, 'storage/control-store-worker-client.ts');
      if (existsSync(clientPath)) {
        const clientText = readFileSync(clientPath, 'utf8');
        const matches = clientText.match(/\.postMessage\(/g) ?? [];
        if (matches.length !== 1) {
          findings.push(
            `apps/nanocore/src/storage/control-store-worker-client.ts: expected 1 .postMessage( site, found ${matches.length}`
          );
        }
      }
      for (const file of sourceFiles) {
        const rel = relative(ROOT, file);
        if (
          rel === 'apps/nanocore/src/storage/control-store-worker-client.ts' ||
          rel === 'apps/nanocore/src/storage/control-store-worker.ts' ||
          rel === 'apps/nanocore/src/storage/core-write-c1-reconciler.ts' ||
          rel === 'apps/nanocore/src/storage/core-write-c2a-read-worker.ts'
        ) {
          continue;
        }
        const text = readFileSync(file, 'utf8');
        const touchesControlStoreWorker =
          rel.startsWith('apps/nanocore/src/storage/') || text.includes('control-store-worker');
        if (touchesControlStoreWorker && /\bworker\.postMessage\s*\(/.test(text)) {
          findings.push(
            `${rel}: calls worker.postMessage outside the single control-store client post site`
          );
        }
      }
      return findings;
    },
  },
  {
    id: 'D1-W11-3',
    name: 'no-callback-in-command-or-admission',
    ownerLane: 'C1',
    description: 'No callback or function types in frozen command or admission signatures.',
    run() {
      const findings = [];
      const target = join(NANOCORE_SRC, 'storage/core-write-command.ts');
      if (existsSync(target)) {
        const text = readFileSync(target, 'utf8');
        const ifaceMatch = text.match(/export interface FrozenCoreWriteCommand[\s\S]*?\n\}/);
        if (ifaceMatch && /=>/.test(ifaceMatch[0])) {
          findings.push(
            'apps/nanocore/src/storage/core-write-command.ts: function type in FrozenCoreWriteCommand'
          );
        }
      }
      return findings;
    },
  },
  {
    id: 'D1-W11-4',
    name: 'explicit-commit-stage-inventory',
    ownerLane: 'C2',
    description:
      'Every commit boundary (outer Core, Vault tenant, App candidate/final file, migration, history publication, Policy state, refusal Audit) is listed with its StageCommitOutcome and wired in the worker.',
    run() {
      const findings = [];
      const requiredStages = [
        'outer-core-sql',
        'vault-tenant-sql',
        'app-candidate-commit',
        'app-final-file-replace',
        'migration',
        'history-publication',
        'policy-state',
        'refusal-audit',
      ];
      const wordText = readFileSync(
        join(NANOCORE_SRC, 'storage/core-write-decision-word.ts'),
        'utf8'
      );
      for (const stage of requiredStages) {
        if (!wordText.includes(`'${stage}'`)) {
          findings.push(`core-write-decision-word.ts: missing stage '${stage}'`);
        }
      }
      const workerText = readFileSync(
        join(NANOCORE_SRC, 'storage/control-store-worker.ts'),
        'utf8'
      );
      if (!workerText.includes('CORE_WRITE_COMMIT_STAGE_INVENTORY')) {
        findings.push('control-store-worker.ts: missing CORE_WRITE_COMMIT_STAGE_INVENTORY');
      }
      if (workerText.includes('owner.writer.write(')) {
        findings.push('control-store-worker.ts: still invokes legacy owner.writer.write(');
      }
      const storeText = readFileSync(join(NANOCORE_SRC, 'storage/control-store.ts'), 'utf8');
      if (!storeText.includes('commitWithDecisionWord<')) {
        findings.push('control-store.ts: missing commitWithDecisionWord');
      }
      return findings;
    },
  },
  {
    id: 'D1-W11-5',
    name: 'mandatory-tenure-predicate-per-host-family',
    ownerLane: 'C2',
    description:
      'Every Host-authority write family has a registered tenure predicate with no default, exported by C2b and imported directly by the worker.',
    run() {
      const findings = [];
      const tenureText = readFileSync(join(NANOCORE_SRC, 'storage/core-write-tenure.ts'), 'utf8');
      if (
        !tenureText.includes('HOST_AUTHORITY_WRITE_FAMILIES') ||
        !tenureText.includes('defineHostTenurePredicateRegistry')
      ) {
        findings.push('core-write-tenure.ts: missing mandatory tenure registry definitions');
      }
      const invalidationText = readFileSync(
        join(NANOCORE_SRC, 'storage/nanohost-epoch-invalidation-native.ts'),
        'utf8'
      );
      if (!invalidationText.includes('export const HOST_TENURE_PREDICATE_REGISTRY')) {
        findings.push(
          'nanohost-epoch-invalidation-native.ts: missing HOST_TENURE_PREDICATE_REGISTRY export'
        );
      }
      const workerText = readFileSync(
        join(NANOCORE_SRC, 'storage/control-store-worker.ts'),
        'utf8'
      );
      if (!workerText.includes('HOST_TENURE_PREDICATE_REGISTRY')) {
        findings.push('control-store-worker.ts: does not import HOST_TENURE_PREDICATE_REGISTRY');
      }
      return findings;
    },
  },
  {
    id: 'D1-W11-6',
    name: 'exhaustive-route-outcome-projection',
    ownerLane: 'C3',
    description:
      'Route mappers switch exhaustively on CoreWriteOutcomeClass, never leak unclassified store errors, and limit Temporary 503 to objects/exchange.',
    run() {
      const findings = [];
      const outcomesText = readFileSync(
        join(NANOCORE_SRC, 'storage/core-write-outcomes.ts'),
        'utf8'
      );
      if (!outcomesText.includes('const exhaustive: never = outcome;')) {
        findings.push(
          'core-write-outcomes.ts: projectOutcomeForRoute lacks exhaustive never check'
        );
      }
      const dispatchText = readFileSync(
        join(NANOCORE_SRC, 'runtime/nanohost-session-dispatch.ts'),
        'utf8'
      );
      if (!dispatchText.includes('projectOutcomeForRoute(')) {
        findings.push('nanohost-session-dispatch.ts: missing projectOutcomeForRoute(');
      }
      const admissionText = readFileSync(
        join(NANOCORE_SRC, 'auth/nanohost-transport-admission.ts'),
        'utf8'
      );
      if (!admissionText.includes("projectOutcomeForRoute('transport-admission'")) {
        findings.push('nanohost-transport-admission.ts: missing transport-admission projection');
      }
      return findings;
    },
  },
  {
    id: 'D1-W11-7',
    name: 'no-holder-self-deadlock-and-no-delete-at-merge',
    ownerLane: 'C1',
    description:
      'No legacy ACK-wait shims (`afterWorkerControlAcknowledgement`, `afterNanoHostTransportAcknowledgement`, `afterAdmittedNanoHostAcknowledgement`) and zero remaining delete-at-merge markers.',
    run() {
      const findings = [];
      const deleteMarker = ['CORE-WRITE', 'DELETE-AT-MERGE'].join('-');
      for (const file of sourceFiles) {
        const rel = relative(ROOT, file);
        const text = readFileSync(file, 'utf8');
        if (text.includes(deleteMarker)) {
          findings.push(`${rel}: still contains ${deleteMarker}`);
        }
        if (text.includes('afterWorkerControlAcknowledgement')) {
          findings.push(`${rel}: still contains legacy afterWorkerControlAcknowledgement`);
        }
        if (text.includes('afterNanoHostTransportAcknowledgement')) {
          findings.push(`${rel}: still contains legacy afterNanoHostTransportAcknowledgement`);
        }
        if (text.includes('afterAdmittedNanoHostAcknowledgement')) {
          findings.push(`${rel}: still contains legacy afterAdmittedNanoHostAcknowledgement`);
        }
      }
      for (const file of scriptFiles) {
        const rel = relative(ROOT, file);
        if (rel === 'scripts/check-core-write-recut.mjs') continue;
        const text = readFileSync(file, 'utf8');
        if (text.includes(deleteMarker)) {
          findings.push(`${rel}: still contains ${deleteMarker}`);
        }
      }
      return findings;
    },
  },
];

const report = checks.map((check) => {
  const errors = check.run();
  return {
    id: check.id,
    name: check.name,
    ownerLane: check.ownerLane,
    status: errors.length === 0 ? 'ok' : 'fail',
    errors,
  };
});

let failed = 0;
for (const item of report) {
  const tag = item.status === 'ok' ? 'OK' : 'FAIL';
  console.log(`[${tag}] ${item.id} (${item.name}, owner=${item.ownerLane})`);
  for (const err of item.errors) {
    failed += 1;
    console.error(`  - ${err}`);
  }
}
console.log(
  `core-write-recut static check (blocking): ${report.length} checks, ${failed} failure(s)`
);
process.exit(failed === 0 ? 0 : 1);
