#!/usr/bin/env node
/**
 * Core Write Re-Cut Lane C3 Static Check (D1-W11-6).
 *
 * Enforces C3's structural invariants:
 * 1. Exhaustive `projectOutcomeForRoute` usage in `nanohost-session-dispatch.ts` and `nanohost-transport-admission.ts`.
 * 2. Classified `Temporary` 503 restricted strictly to `'objects-exchange'`.
 * 3. Zero `mutationChain` / `runSerializedMutation` in `nanohost-object-exchange.ts`.
 * 4. Zero `: activeLeaseTarget` fallback in `nanohost-session-dispatch.ts`.
 * 5. Zero `coreAllocationCommitted` local flag in `turn-executor-factory.ts`.
 * 6. Zero production calls to `afterWorkerControlAcknowledgement` / `afterNanoHostTransportAcknowledgement`
 *    in C3's owned runtime/auth/routes/diagnostics/app files (outside `// CORE-WRITE-DELETE-AT-MERGE` shims).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SRC = join(ROOT, 'apps/nanocore/src');

function readRel(relPath) {
  return readFileSync(join(SRC, relPath), 'utf8');
}

const failures = [];

function check(name, fn) {
  const errs = fn();
  if (errs.length === 0) {
    console.log(`[OK] ${name}`);
  } else {
    console.log(`[FAIL] ${name}`);
    for (const err of errs) {
      console.log(`  - ${err}`);
      failures.push(`${name}: ${err}`);
    }
  }
}

check('D1-W11-6/exhaustive-route-projection', () => {
  const errs = [];
  const outcomes = readRel('storage/core-write-outcomes.ts');
  if (!outcomes.includes('const exhaustive: never = outcome;')) {
    errs.push('storage/core-write-outcomes.ts lacks exhaustive never check');
  }
  const dispatch = readRel('runtime/nanohost-session-dispatch.ts');
  if (!dispatch.includes('projectOutcomeForRoute(')) {
    errs.push('runtime/nanohost-session-dispatch.ts does not call projectOutcomeForRoute');
  }
  if (!dispatch.includes('const exhaustive: never')) {
    errs.push('runtime/nanohost-session-dispatch.ts lacks exhaustive never switch check');
  }
  const admission = readRel('auth/nanohost-transport-admission.ts');
  if (!admission.includes("projectOutcomeForRoute('transport-admission'")) {
    errs.push(
      "auth/nanohost-transport-admission.ts does not call projectOutcomeForRoute('transport-admission')"
    );
  }
  if (!admission.includes('const exhaustive: never')) {
    errs.push('auth/nanohost-transport-admission.ts lacks exhaustive never switch check');
  }
  return errs;
});

check('D1-W11-6/temporary-503-exchange-only', () => {
  const errs = [];
  const outcomes = readRel('storage/core-write-outcomes.ts');
  if (!outcomes.includes("route === 'objects-exchange'")) {
    errs.push("storage/core-write-outcomes.ts must restrict Temporary 503 to 'objects-exchange'");
  }
  const dispatch = readRel('runtime/nanohost-session-dispatch.ts');
  if (!dispatch.includes("projectClassifiedRouteError('objects-exchange'")) {
    errs.push(
      "runtime/nanohost-session-dispatch.ts must route 'objects-exchange' through projectClassifiedRouteError"
    );
  }
  if (!dispatch.includes('projectOutcomeForRoute(route,')) {
    errs.push(
      'runtime/nanohost-session-dispatch.ts must delegate route projection to projectOutcomeForRoute'
    );
  }
  return errs;
});

check('D1-W11-6/no-exchange-mutation-chain', () => {
  const errs = [];
  const exchange = readRel('runtime/nanohost-object-exchange.ts');
  if (/\bmutationChain\b/.test(exchange)) {
    errs.push('runtime/nanohost-object-exchange.ts still references mutationChain');
  }
  if (/\brunSerializedMutation\b/.test(exchange)) {
    errs.push('runtime/nanohost-object-exchange.ts still references runSerializedMutation');
  }
  return errs;
});

check('D1-W11-6/no-active-lease-target-fallback', () => {
  const errs = [];
  const dispatch = readRel('runtime/nanohost-session-dispatch.ts');
  if (/:\s*activeLeaseTarget\b/.test(dispatch)) {
    errs.push('runtime/nanohost-session-dispatch.ts still contains `: activeLeaseTarget` fallback');
  }
  return errs;
});

check('D1-W11-6/no-core-allocation-committed-flag', () => {
  const errs = [];
  const factory = readRel('runtime/turn-executor-factory.ts');
  if (/\bcoreAllocationCommitted\b/.test(factory)) {
    errs.push('runtime/turn-executor-factory.ts still contains local coreAllocationCommitted flag');
  }
  return errs;
});

check('D1-W11-6/no-production-ack-wait-calls', () => {
  const errs = [];
  const c3ProdFiles = [
    'app.ts',
    'index.ts',
    'diagnostics/readiness.ts',
    'operation-composition.ts',
    'auth/nanohost-operations.ts',
    'runtime/turn-executor-factory.ts',
    'runtime/worker-control-gateway.ts',
    'runtime/credential-helper-exchange.ts',
    'runtime/openkit-work-mcp.ts',
    'llm/gateway-routes.ts',
    'worker-mcp-routes.ts',
  ];
  const callRe =
    /\b(?:this\.|gateway\.|workerControlGateway\.|dependencies\.|input\.)?(?:afterWorkerControlAcknowledgement|afterNanoHostTransportAcknowledgement)\s*\(/;
  for (const rel of c3ProdFiles) {
    const lines = readRel(rel).split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!callRe.test(line)) continue;
      // Allow declaration lines marked with CORE-WRITE-DELETE-AT-MERGE within 4 lines above.
      const windowText = lines.slice(Math.max(0, i - 4), i + 1).join('\n');
      if (windowText.includes('CORE-WRITE-DELETE-AT-MERGE')) continue;
      errs.push(`${rel}:${i + 1}: unexpected production ACK-wait call: ${line.trim()}`);
    }
  }
  return errs;
});

if (failures.length > 0) {
  console.error(`C3 static check failed (${failures.length} violation(s)).`);
  process.exit(1);
}

console.log('C3 static check (D1-W11-6): 6/6 checks passed.');
process.exit(0);
