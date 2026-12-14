#!/usr/bin/env node
/**
 * Core Write Re-Cut D1-W11 Static-Check Skeleton (warn-only in C0, always exits 0).
 *
 * Each named check maps 1:1 to a Delta 1 D1-W11 invariant and declares its single owner lane
 * (`C1`, `C2`, or `C3`) that tightens it to blocking at the merge point.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const NANOCORE_SRC = join(ROOT, 'apps/nanocore/src');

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

const sourceFiles = walkTsFiles(NANOCORE_SRC);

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
      'Only the client post function in `control-store-worker-client.ts` reaches a worker port.',
    run() {
      const findings = [];
      for (const file of sourceFiles) {
        const rel = relative(ROOT, file);
        if (
          rel === 'apps/nanocore/src/storage/control-store-worker-client.ts' ||
          rel === 'apps/nanocore/src/storage/control-store-worker.ts'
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
      'Every commit boundary (outer Core, Vault tenant, App candidate/final file, migration, history publication, Policy state, refusal Audit) is listed with its StageCommitOutcome.',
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
      const text = readFileSync(join(NANOCORE_SRC, 'storage/core-write-decision-word.ts'), 'utf8');
      for (const stage of requiredStages) {
        if (!text.includes(`'${stage}'`)) {
          findings.push(`core-write-decision-word.ts: missing stage '${stage}'`);
        }
      }
      // C2 tightens this check to verify each concrete commit boundary file emits StageCommitOutcome.
      return findings;
    },
  },
  {
    id: 'D1-W11-5',
    name: 'mandatory-tenure-predicate-per-host-family',
    ownerLane: 'C2',
    description:
      'Every Host-authority write family has a registered tenure predicate with no default.',
    run() {
      const findings = [];
      const text = readFileSync(join(NANOCORE_SRC, 'storage/core-write-tenure.ts'), 'utf8');
      if (
        !text.includes('HOST_AUTHORITY_WRITE_FAMILIES') ||
        !text.includes('defineHostTenurePredicateRegistry')
      ) {
        findings.push('core-write-tenure.ts: missing mandatory tenure registry definitions');
      }
      // C2 tightens this check to assert the production worker registry calls defineHostTenurePredicateRegistry.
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
      const text = readFileSync(join(NANOCORE_SRC, 'storage/core-write-outcomes.ts'), 'utf8');
      if (!text.includes('const exhaustive: never = outcome;')) {
        findings.push(
          'core-write-outcomes.ts: projectOutcomeForRoute lacks exhaustive never check'
        );
      }
      // C3 tightens this check across nanohost-session-dispatch.ts and nanohost-transport-admission.ts.
      return findings;
    },
  },
  {
    id: 'D1-W11-7',
    name: 'no-holder-self-deadlock-and-exact-generation',
    ownerLane: 'C1',
    description:
      'Lifecycle/cut holders never wait for a command they exclude or a second gate while holding a first; pin/recovery/cleanup inside a cut targets only the original generation.',
    run() {
      const findings = [];
      const clientPath = join(NANOCORE_SRC, 'storage/control-store-worker-client.ts');
      if (existsSync(clientPath)) {
        const text = readFileSync(clientPath, 'utf8');
        if (text.includes('afterWorkerControlAcknowledgement')) {
          findings.push(
            'PENDING(C1): control-store-worker-client.ts still contains legacy afterWorkerControlAcknowledgement (to be deleted in C1)'
          );
        }
      }
      return findings;
    },
  },
];

const report = checks.map((check) => {
  const warnings = check.run();
  return {
    id: check.id,
    name: check.name,
    ownerLane: check.ownerLane,
    status: warnings.length === 0 ? 'ok' : 'warn',
    warnings,
  };
});

for (const item of report) {
  const tag = item.status === 'ok' ? 'OK' : 'WARN';
  console.log(`[${tag}] ${item.id} (${item.name}, owner=${item.ownerLane})`);
  for (const warning of item.warnings) {
    console.log(`  - ${warning}`);
  }
}
console.log(
  `core-write-recut static check skeleton: ${report.length} checks, ${report.filter((r) => r.status === 'warn').length} warn (warn-only in C0, exit 0)`
);
process.exit(0);
