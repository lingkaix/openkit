import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  analyzeStructure,
  D4_BAND,
  emptyBaseline,
  evaluateBaseline,
  PRIMITIVE_OWNERS,
  shrinkBaseline,
  snapshotBaseline,
} from '../scripts/check-structure.mjs';

const script = fileURLToPath(new URL('../scripts/check-structure.mjs', import.meta.url));

function withTree(files, run) {
  const root = mkdtempSync(join(tmpdir(), 'check-structure-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text);
  }
  try {
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function hasKey(findings, detector, pattern) {
  return Object.keys(findings[detector]).some((key) => pattern.test(key));
}

const framed = [
  "import { createHash } from 'node:crypto';",
  'export function hash(value: unknown) {',
  "  return createHash('sha256').update(JSON.stringify(value)).digest('hex');",
  '}',
  '',
].join('\n');

test('D1 finds canonical JSON, digest framing and Workspace denials outside their owners', () => {
  const files = {
    'apps/nanocore/src/bad.ts': [
      "import { createHash } from 'node:crypto';",
      'export function stableStringify(value: unknown) { return JSON.stringify(value); }',
      'export function pack(value: Record<string, unknown>) {',
      '  const keys = Object.keys(value).sort();',
      '  return JSON.stringify(keys);',
      '}',
      'export function show(value: Record<string, unknown>, rows: string[]) {',
      '  rows.sort();',
      '  return JSON.stringify(Object.keys(value));',
      '}',
      "export function deny() { throw new OperationError('workspace_access_denied', 'no', 403); }",
      "export function denied() { return { kind: 'denied', code: 'workspace_access_denied' }; }",
      "export function other() { throw new OperationError('forbidden', 'no', 403); }",
      "export function compare(code: string) { if (code === 'workspace_access_denied') return false; return true; }",
      'export function viaLocal(value: unknown) {',
      '  const text = JSON.stringify(value);',
      "  const hash = createHash('sha256');",
      '  hash.update(text);',
      "  return hash.digest('hex');",
      '}',
      'export function viaName(value: unknown) {',
      "  return createHash('sha256').update(stableStringify(value)).digest('hex');",
      '}',
      'export function raw(value: Buffer) {',
      "  return createHash('sha256').update(value).digest('hex');",
      '}',
      '',
    ].join('\n'),
    'apps/nanocore/src/operation-error.ts':
      "export const DENIED = () => { throw new Error('workspace_access_denied'); };\n",
    'apps/nanocore/src/owned.ts': framed,
    'apps/nanocore/src/skip.test.ts': framed,
    'apps/nanocore/src/sample.fixture.ts': framed,
    'apps/nanocore/src/types.d.ts': 'export function stableStringify(v: unknown): string;\n',
    'apps/nanocore/src/test-support/hidden.ts': framed,
    'apps/nanocore/src/generated/gen.ts': framed,
    'scripts/nope.ts':
      'export function stableStringify(v: unknown) { return JSON.stringify(v); }\n',
    'apps/nanocore/src/gen-header.ts':
      '/* @generated */\nexport function stableStringify(v: unknown) { return JSON.stringify(v); }\n',
  };
  withTree(files, (root) => {
    const owners = { ...PRIMITIVE_OWNERS, 'digest-framing': ['apps/nanocore/src/owned.ts'] };
    const { findings } = analyzeStructure(root, { owners });
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: stableStringify :: canonical-json$/), true);
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: pack :: canonical-json$/), true);
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: show ::/), false);
    assert.equal(
      hasKey(findings, 'D1', /bad\.ts :: deny :: auth-code:workspace_access_denied$/),
      true
    );
    assert.equal(
      hasKey(findings, 'D1', /bad\.ts :: denied :: auth-code:workspace_access_denied$/),
      true
    );
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: (other|compare) ::/), false);
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: viaLocal :: digest-framing$/), true);
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: viaName :: digest-framing$/), true);
    assert.equal(hasKey(findings, 'D1', /bad\.ts :: raw ::/), false);
    assert.equal(hasKey(findings, 'D1', /owned\.ts|operation-error\.ts/), false);
    assert.equal(
      hasKey(
        findings,
        'D1',
        /skip\.test|fixture|types\.d\.ts|test-support|generated|gen-header|nope/
      ),
      false
    );
    assert.equal(evaluateBaseline(findings, emptyBaseline()).violations.length > 0, true);
    assert.equal(evaluateBaseline(findings, snapshotBaseline(findings)).violations.length, 0);
  });
});

test('D2 fails new value edges inside a cycle and ignores type-only imports', () => {
  withTree(
    {
      'apps/nanocore/src/cycle/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
      'apps/nanocore/src/cycle/b.ts': "import { a } from './a.js';\nexport const b = 1;\n",
      'apps/nanocore/src/typed/a.ts':
        "import type { B } from './b.js';\nexport const a = 1;\nexport type A = number;\n",
      'apps/nanocore/src/typed/b.ts':
        "import { a } from './a.js';\nexport const b = a;\nexport type B = number;\n",
      'apps/nanocore/src/dyn/a.ts':
        "export const a = 1;\nexport const load = () => import('./b.js');\n",
      'apps/nanocore/src/dyn/b.ts': "import { a } from './a.js';\nexport const b = a;\n",
      'apps/nanocore/src/mix/a.ts':
        "import { type A, b } from './b.js';\nexport const a = b;\nexport type A = number;\n",
      'apps/nanocore/src/mix/b.ts':
        "import { a } from './a.js';\nexport const b = 1;\nexport type B = number;\n",
    },
    (root) => {
      const { findings } = analyzeStructure(root);
      assert.equal(hasKey(findings, 'D2', /cycle\/a\.ts -> .*cycle\/b\.ts$/), true);
      assert.equal(hasKey(findings, 'D2', /cycle\/b\.ts -> .*cycle\/a\.ts$/), true);
      assert.equal(hasKey(findings, 'D2', /typed\//), false);
      assert.equal(hasKey(findings, 'D2', /dyn\/a\.ts -> .*dyn\/b\.ts$/), true);
      assert.equal(hasKey(findings, 'D2', /mix\/a\.ts -> .*mix\/b\.ts$/), true);
      const red = evaluateBaseline(findings, emptyBaseline());
      assert.equal(
        red.violations.some((item) => item.detector === 'D2'),
        true
      );
      assert.equal(evaluateBaseline(findings, snapshotBaseline(findings)).violations.length, 0);
    }
  );
});

test('Signals are recorded but never compared with the baseline', () => {
  const depth = Math.max(6, D4_BAND);
  let body = 'return 1;';
  for (let index = 0; index < depth; index += 1) body = `if (a) { ${body} }`;
  const functions = Array.from({ length: 10 }, (_, index) => {
    const value = index < 2 ? 'return shared;' : `return ${index};`;
    return `export function f${index}() { ${value} }`;
  }).join('\n');
  withTree(
    {
      'apps/nanocore/src/complexity.ts': [
        'export function flat(a: number, b: number) { if (a) return 1; if (b) return 2; return 0; }',
        `export function deep(a: number) { ${body} }`,
        '',
      ].join('\n'),
      'apps/nanocore/src/klass.ts': [
        'export class Store {',
        '  a() { return this.hub + this.onlyA; }',
        '  b() { return this.hub + this.onlyB; }',
        '  c() { return this.onlyC; }',
        '}',
        '',
      ].join('\n'),
      'apps/nanocore/src/mod.ts': `const shared = 1;\n${functions}\n`,
      'apps/nanocore/src/scale.ts': [
        'type Store = { listThreads(id: string): number[] };',
        'export function bad(store: Store) { return store.listThreads("a").filter((item) => item > 0); }',
        'export function other(items: number[]) { return items.find((item) => item > 0); }',
        '',
      ].join('\n'),
      'apps/nanocore/src/pass.ts': [
        'export function forward(a: number) { return target(a); }',
        'export type T = number;',
        '',
      ].join('\n'),
    },
    (root) => {
      const { findings } = analyzeStructure(root);
      const deep = 'apps/nanocore/src/complexity.ts :: deep';
      assert.equal(findings.D4[deep].value, (depth * (depth + 1)) / 2);
      assert.equal(hasKey(findings, 'D4', /:: flat$/), false);
      assert.equal(findings.D5['apps/nanocore/src/klass.ts :: Store :: lcom4'].value, 3);
      assert.equal(findings.D5['apps/nanocore/src/mod.ts :: <module> :: lcom4'].value, 9);
      assert.equal(findings.D6['apps/nanocore/src/scale.ts :: bad :: listThreads.filter'].value, 1);
      assert.equal(hasKey(findings, 'D6', /:: other ::/), false);
      assert.equal(hasKey(findings, 'D7', /pass\.ts :: <module> :: pass-through$/), true);
      assert.deepEqual(evaluateBaseline(findings, emptyBaseline()), {
        violations: [],
        shrinkable: 0,
      });
      const report = spawnSync(process.execPath, [script, '--root', root, '--report'], {
        encoding: 'utf8',
      });
      assert.equal(report.status, 0, report.stderr);
      assert.match(report.stdout, /complexity\.ts:\d+ apps\/nanocore\/src\/complexity\.ts :: deep/);
    }
  );
});

test('--update removes vanished entries, lowers values, and never adds', () => {
  withTree({ 'apps/nanocore/src/owned.ts': framed }, (root) => {
    const { findings } = analyzeStructure(root);
    const key = 'apps/nanocore/src/owned.ts :: hash :: digest-framing';
    assert.equal(findings.D1[key].value, 1);
    const base = emptyBaseline();
    base.D1[key] = 4;
    base.D1['apps/nanocore/src/gone.ts :: hash :: digest-framing'] = 2;
    assert.equal(evaluateBaseline(findings, base).shrinkable, 2);
    assert.deepEqual(shrinkBaseline(base, findings), { D1: { [key]: 1 }, D2: {} });
    assert.deepEqual(shrinkBaseline(emptyBaseline(), findings), emptyBaseline());
    const lower = emptyBaseline();
    lower.D1[key] = 0;
    assert.equal(shrinkBaseline(lower, findings).D1[key], 0);
    assert.equal(evaluateBaseline(findings, lower).violations[0].kind, 'grew');

    const file = join(root, 'baseline.json');
    writeFileSync(file, `${JSON.stringify(base)}\n`);
    const run = spawnSync(
      process.execPath,
      [script, '--root', root, '--baseline', file, '--update'],
      {
        encoding: 'utf8',
      }
    );
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { D1: { [key]: 1 }, D2: {} });
  });
});

test('--init writes a snapshot once and refuses an existing baseline', () => {
  const source =
    'export function stableStringify(value: unknown) { return JSON.stringify(value); }\n';
  withTree({ 'apps/nanocore/src/keep.ts': source }, (root) => {
    const baseline = join(root, 'baseline.json');
    const args = [script, '--root', root, '--baseline', baseline, '--init'];
    const first = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(first.status, 0, first.stderr);
    assert.deepEqual(JSON.parse(readFileSync(baseline, 'utf8')), {
      D1: { 'apps/nanocore/src/keep.ts :: stableStringify :: canonical-json': 1 },
      D2: {},
    });
    const bytes = readFileSync(baseline, 'utf8');
    const second = spawnSync(process.execPath, args, { encoding: 'utf8' });
    assert.equal(second.status, 2);
    assert.match(second.stderr, /baseline already exists/);
    assert.equal(readFileSync(baseline, 'utf8'), bytes);
    rmSync(baseline);
    writeFileSync(
      join(root, 'apps/nanocore/src/new.ts'),
      source.replace('stableStringify', 'stableValueJson')
    );
    writeFileSync(baseline, `${JSON.stringify(emptyBaseline())}\n`);
    const red = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline], {
      encoding: 'utf8',
    });
    assert.equal(red.status, 1);
    assert.match(red.stdout, /new\.ts:1 D1 use the canonical-json owner/);
  });
});

test('D1 finds sandbox.delete effects outside their owner and ignores type-only or non-production sites', () => {
  // Owner path and key format from docs/toolchain.md#structural-fitness-check.
  assert.deepEqual(PRIMITIVE_OWNERS['sandbox-delete-effect'], [
    'apps/nanocore/src/runtime/nanohost-effect-identity.ts',
  ]);
  const files = {
    'apps/nanocore/src/runtime/nanohost-effect-identity.ts': [
      "export const OWNED_DELETE_OP = 'sandbox.delete';",
      "export function createNanoHostEffectRequest() { return { op: 'sandbox.delete' }; }",
      '',
    ].join('\n'),
    'apps/nanocore/src/runtime/bad-delete.ts': [
      "export const TOP_LEVEL_DELETE = 'sandbox.delete';",
      "export function issueDelete() { return 'sandbox.delete'; }",
      'export function issueTwoDeletes() {',
      "  const first = 'sandbox.delete';",
      '  const second = `sandbox.delete`;',
      '  return [first, second];',
      '}',
      'export class SandboxCleaner {',
      "  execute() { return { op: 'sandbox.delete' }; }",
      '}',
      '',
    ].join('\n'),
    'packages/protocol/src/bad-delete.ts': "export const PROTOCOL_DELETE = 'sandbox.delete';\n",
    'apps/nanocore/src/runtime/type-only-delete.ts': [
      "export type Op = 'sandbox.delete';",
      'export interface DeleteEnvelope {',
      "  op: 'sandbox.delete';",
      "  send(kind: 'sandbox.delete'): 'sandbox.delete';",
      '}',
      "export function typedParamAndReturn(op: 'sandbox.delete'): 'sandbox.delete' {",
      '  return op;',
      '}',
      "export function typedGeneric<T extends 'sandbox.delete'>(op: T): T {",
      '  return op;',
      '}',
      "declare const ambientDeleteOp: 'sandbox.delete';",
      '',
    ].join('\n'),
    'apps/nanocore/src/runtime/delete.test.ts': "export const t = 'sandbox.delete';\n",
    'apps/nanocore/src/runtime/delete.spec.ts': "export const s = 'sandbox.delete';\n",
    'apps/nanocore/src/runtime/delete.fixture.ts': "export const f = 'sandbox.delete';\n",
    'apps/nanocore/src/runtime/delete-types.d.ts': "export declare const d = 'sandbox.delete';\n",
    'apps/nanocore/src/test-support/delete-helper.ts': "export const h = 'sandbox.delete';\n",
    'apps/nanocore/src/generated/delete-gen.ts': "export const g = 'sandbox.delete';\n",
    'apps/nanocore/src/runtime/delete-gen-header.ts':
      "/* @generated */\nexport const gh = 'sandbox.delete';\n",
  };

  withTree(files, (root) => {
    const { findings } = analyzeStructure(root);
    const topKey = 'apps/nanocore/src/runtime/bad-delete.ts :: <module> :: sandbox-delete-effect';
    const fnKey = 'apps/nanocore/src/runtime/bad-delete.ts :: issueDelete :: sandbox-delete-effect';
    const doubleKey =
      'apps/nanocore/src/runtime/bad-delete.ts :: issueTwoDeletes :: sandbox-delete-effect';
    const methodKey =
      'apps/nanocore/src/runtime/bad-delete.ts :: SandboxCleaner.execute :: sandbox-delete-effect';
    const pkgKey = 'packages/protocol/src/bad-delete.ts :: <module> :: sandbox-delete-effect';

    assert.equal(findings.D1[topKey]?.value, 1);
    assert.equal(findings.D1[fnKey]?.value, 1);
    assert.equal(
      findings.D1[fnKey]?.hint,
      'use the sandbox-delete-effect owner apps/nanocore/src/runtime/nanohost-effect-identity.ts'
    );
    assert.equal(findings.D1[doubleKey]?.value, 2);
    assert.equal(findings.D1[methodKey]?.value, 1);
    assert.equal(findings.D1[pkgKey]?.value, 1);

    assert.equal(
      hasKey(findings, 'D1', /nanohost-effect-identity\.ts :: .* :: sandbox-delete-effect$/),
      false
    );
    assert.equal(
      hasKey(findings, 'D1', /type-only-delete\.ts :: .* :: sandbox-delete-effect$/),
      false
    );
    assert.equal(
      hasKey(
        findings,
        'D1',
        /(?:delete\.(?:test|spec|fixture)|delete-types\.d\.ts|test-support|generated|delete-gen-header)/
      ),
      false
    );

    const singleSiteBase = snapshotBaseline(findings);
    singleSiteBase.D1[doubleKey] = 1;
    const growth = evaluateBaseline(findings, singleSiteBase);
    assert.equal(growth.violations.length, 1);
    assert.equal(growth.violations[0].key, doubleKey);
    assert.equal(growth.violations[0].kind, 'grew');
    assert.equal(growth.violations[0].baseline, 1);
    assert.equal(growth.violations[0].value, 2);
  });
});

test('D1 finds exported sandbox closeout deciders in runtime, bootstrap, and storage outside the closeout owner', () => {
  // Owner path and scoped directories from docs/toolchain.md#structural-fitness-check.
  assert.deepEqual(PRIMITIVE_OWNERS['sandbox-closeout-decider'], [
    'apps/nanocore/src/closeout/index.ts',
  ]);
  const files = {
    'apps/nanocore/src/closeout/index.ts': [
      'export function retireOwnedSandbox() { return 1; }',
      'export function releaseOwnedSandbox() { return 1; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/runtime/designated-owner.ts':
      'export function retireCustomOwner() { return 1; }\n',
    'apps/nanocore/src/runtime/closeout-verbs.ts': [
      'export function retireFoo() { return 1; }',
      'export function releaseBar() { return 1; }',
      'export function closeBaz() { return 1; }',
      'export function closeoutSession() { return 1; }',
      'export function coverQux() { return 1; }',
      'export function disposeWorker() { return 1; }',
      'export function abandonTurn() { return 1; }',
      'export function tryReleaseFoo() { return 1; }',
      'export const disposeArrow = () => 1;',
      'function retireLocal() { return 1; }',
      'export { retireLocal };',
      'function plainHelper() { return 1; }',
      'export { plainHelper as abandonAliased };',
      'export const closeoutOps = { disposeChannel() { return 1; } };',
      'export function closeOverloaded(id: string): number;',
      'export function closeOverloaded(id: unknown): number { return Number(Boolean(id)); }',
      'export class RuntimeCloser {',
      '  releaseSlot() { return 1; }',
      '  private retirePrivate() { return 1; }',
      '  protected closeProtected() { return 1; }',
      '  #disposePrivateField() { return 1; }',
      '}',
      '',
    ].join('\n'),
    'apps/nanocore/src/bootstrap/boot-closeout.ts':
      'export function abandonBootTarget() { return 1; }\n',
    'apps/nanocore/src/storage/store-closeout.ts':
      'export function coverDanglingRow() { return 1; }\n',
    'apps/nanocore/src/runtime/closeout-exclusions.ts': [
      'function retireInternalHelper() { return 1; }',
      'const releaseLocalArrow = () => 1;',
      'class UnexportedCloser { disposeLocal() { return retireInternalHelper() + releaseLocalArrow(); } }',
      'export const keepAliveCount = new UnexportedCloser().disposeLocal();',
      'export function recoverFoo() { return 1; }',
      'export function discoverBar() { return 1; }',
      'export function discloseBaz() { return 1; }',
      'export function encloseQux() { return 1; }',
      'export type ReleaseDecision = { settled: boolean };',
      'export interface RetireHandler { retireNow(): void; }',
      'export declare function releaseAmbientOnly(): void;',
      'export abstract class AbstractCloser { abstract closeWithoutBody(): void; }',
      'type DisposeCallback = () => void;',
      'export type { DisposeCallback };',
      '',
    ].join('\n'),
    'apps/nanocore/src/other.ts': 'export function retireOutsideScope() { return 1; }\n',
    'packages/protocol/src/close.ts': 'export function closeProtocolChannel() { return 1; }\n',
  };

  withTree(files, (root) => {
    const { findings } = analyzeStructure(root);
    const expectedRuntimeSymbols = [
      'retireFoo',
      'releaseBar',
      'closeBaz',
      'closeoutSession',
      'coverQux',
      'disposeWorker',
      'abandonTurn',
      'tryReleaseFoo',
      'disposeArrow',
      'retireLocal',
      'abandonAliased',
      'closeoutOps.disposeChannel',
      'closeOverloaded',
      'RuntimeCloser.releaseSlot',
    ];
    for (const symbol of expectedRuntimeSymbols) {
      const key = `apps/nanocore/src/runtime/closeout-verbs.ts :: ${symbol} :: sandbox-closeout-decider`;
      assert.equal(findings.D1[key]?.value, 1, `expected D1 finding for ${key}`);
      assert.equal(
        findings.D1[key]?.hint,
        'use the sandbox-closeout-decider owner apps/nanocore/src/closeout/index.ts'
      );
    }
    assert.equal(
      findings.D1[
        'apps/nanocore/src/bootstrap/boot-closeout.ts :: abandonBootTarget :: sandbox-closeout-decider'
      ]?.value,
      1
    );
    assert.equal(
      findings.D1[
        'apps/nanocore/src/storage/store-closeout.ts :: coverDanglingRow :: sandbox-closeout-decider'
      ]?.value,
      1
    );

    assert.equal(
      hasKey(
        findings,
        'D1',
        /(?:retirePrivate|closeProtected|disposePrivateField) :: sandbox-closeout-decider$/
      ),
      false
    );
    assert.equal(
      hasKey(findings, 'D1', /closeout-exclusions\.ts :: .* :: sandbox-closeout-decider$/),
      false
    );
    assert.equal(
      hasKey(findings, 'D1', /closeout\/index\.ts :: .* :: sandbox-closeout-decider$/),
      false
    );
    assert.equal(hasKey(findings, 'D1', /other\.ts :: .* :: sandbox-closeout-decider$/), false);
    assert.equal(
      hasKey(
        findings,
        'D1',
        /packages\/protocol\/src\/close\.ts :: .* :: sandbox-closeout-decider$/
      ),
      false
    );

    assert.equal(
      findings.D1[
        'apps/nanocore/src/runtime/designated-owner.ts :: retireCustomOwner :: sandbox-closeout-decider'
      ]?.value,
      1
    );
    const customOwned = analyzeStructure(root, {
      owners: {
        ...PRIMITIVE_OWNERS,
        'sandbox-closeout-decider': ['apps/nanocore/src/runtime/designated-owner.ts'],
      },
    });
    assert.equal(
      hasKey(customOwned.findings, 'D1', /designated-owner\.ts :: .* :: sandbox-closeout-decider$/),
      false
    );
  });
});

test('D1 records units in multi-module bridge files and skips single-module, unmapped, or map-free trees', () => {
  const moduleMap = JSON.stringify(
    {
      version: 1,
      sourceRoot: 'apps/nanocore/src',
      modules: [
        {
          id: 'M1',
          name: 'FirstOwner',
          ownedObjects: [],
          pathGlobs: ['apps/nanocore/src/runtime/bridge.ts', 'apps/nanocore/src/storage/*.ts'],
          publicEntryPoints: [],
        },
        {
          id: 'M2',
          name: 'SecondOwner',
          ownedObjects: [],
          pathGlobs: [
            'apps/nanocore/src/runtime/*.ts',
            'apps/nanocore/src/runtime/single-owner.ts',
          ],
          publicEntryPoints: [],
        },
      ],
    },
    null,
    2
  );
  const bridgeSource = [
    'export interface BridgeConfig { id: string; }',
    'export type BridgeMode = "fast" | "safe";',
    'export function topBridgeFn() { return 1; }',
    'export const topBridgeArrow = () => 2;',
    'export const bridgeOps = { runOp() { return 6; } };',
    'export class BridgeCoordinator {',
    '  constructor() {}',
    '  runStep() { return 3; }',
    '}',
    'export function createBridgeFactory(flag = true) {',
    '  function innerStep() { return 4; }',
    '  const innerArrow = () => 5;',
    '  if (flag) {',
    '    const dupInner = () => 7;',
    '    dupInner();',
    '  } else {',
    '    const dupInner = () => 8;',
    '    dupInner();',
    '  }',
    '  return { innerStep, innerArrow };',
    '}',
    '',
  ].join('\n');
  const singleUnitSource = [
    'export function singleFn() { return 1; }',
    'export class SingleOwnerClass { act() { return 2; } }',
    'export function createSingleFactory() {',
    '  function singleInner() { return 3; }',
    '  return { singleInner };',
    '}',
    '',
  ].join('\n');

  withTree(
    {
      'docs/core/module-map.json': `${moduleMap}\n`,
      'apps/nanocore/src/runtime/bridge.ts': bridgeSource,
      'apps/nanocore/src/runtime/single-owner.ts': singleUnitSource,
      'apps/nanocore/src/unmapped/zero-owner.ts': singleUnitSource,
    },
    (root) => {
      const { findings } = analyzeStructure(root);
      // Exact hint required by docs/toolchain.md#structural-fitness-check for multi-module-unit.
      const expectedHint =
        'do not add new units to a multi-module bridge file; extract to a single-owner module';
      const expectedBridgeSymbols = [
        'topBridgeFn',
        'topBridgeArrow',
        'bridgeOps.runOp',
        'BridgeCoordinator',
        'BridgeCoordinator.constructor',
        'BridgeCoordinator.runStep',
        'createBridgeFactory',
        'createBridgeFactory.innerStep',
        'createBridgeFactory.innerArrow',
      ];
      for (const symbol of expectedBridgeSymbols) {
        const key = `apps/nanocore/src/runtime/bridge.ts :: ${symbol} :: multi-module-unit`;
        assert.equal(findings.D1[key]?.value, 1, `expected multi-module-unit finding for ${key}`);
        assert.equal(findings.D1[key]?.hint, expectedHint);
      }
      const dupInnerKey =
        'apps/nanocore/src/runtime/bridge.ts :: createBridgeFactory.dupInner :: multi-module-unit';
      assert.equal(findings.D1[dupInnerKey]?.value, 2);
      assert.equal(findings.D1[dupInnerKey]?.hint, expectedHint);
      assert.equal(
        hasKey(findings, 'D1', /(?:BridgeConfig|BridgeMode) :: multi-module-unit$/),
        false
      );
      assert.equal(hasKey(findings, 'D1', /single-owner\.ts :: .* :: multi-module-unit$/), false);
      assert.equal(hasKey(findings, 'D1', /zero-owner\.ts :: .* :: multi-module-unit$/), false);
    }
  );

  withTree({ 'apps/nanocore/src/runtime/bridge.ts': bridgeSource }, (root) => {
    const { findings } = analyzeStructure(root);
    assert.equal(hasKey(findings, 'D1', /:: multi-module-unit$/), false);
  });
});

test('Shrink-only baseline evaluation and --update cover all three new D1 kinds without adding or raising keys', () => {
  const moduleMap = JSON.stringify({
    version: 1,
    sourceRoot: 'apps/nanocore/src',
    modules: [
      { id: 'M1', name: 'A', ownedObjects: [], pathGlobs: ['apps/nanocore/src/bridge.ts'] },
      { id: 'M2', name: 'B', ownedObjects: [], pathGlobs: ['apps/nanocore/src/bridge.ts'] },
    ],
  });
  const files = {
    'docs/core/module-map.json': `${moduleMap}\n`,
    'apps/nanocore/src/del.ts': "export function sendDelete() { return 'sandbox.delete'; }\n",
    'apps/nanocore/src/runtime/closer.ts': 'export function retireTarget() { return 1; }\n',
    'apps/nanocore/src/bridge.ts': [
      'export function createBridge() {',
      '  function innerOne() { return 1; }',
      '  return { innerOne };',
      '}',
      '',
    ].join('\n'),
  };

  withTree(files, (root) => {
    const delKey = 'apps/nanocore/src/del.ts :: sendDelete :: sandbox-delete-effect';
    const closeKey =
      'apps/nanocore/src/runtime/closer.ts :: retireTarget :: sandbox-closeout-decider';
    const factoryKey = 'apps/nanocore/src/bridge.ts :: createBridge :: multi-module-unit';
    const innerKey = 'apps/nanocore/src/bridge.ts :: createBridge.innerOne :: multi-module-unit';

    const { findings } = analyzeStructure(root);
    assert.equal(findings.D1[delKey]?.value, 1);
    assert.equal(findings.D1[closeKey]?.value, 1);
    assert.equal(findings.D1[factoryKey]?.value, 1);
    assert.equal(findings.D1[innerKey]?.value, 1);

    const fromEmpty = evaluateBaseline(findings, emptyBaseline());
    assert.equal(fromEmpty.violations.length, 4);

    const oversized = {
      D1: {
        [delKey]: 3,
        [closeKey]: 2,
        [factoryKey]: 1,
        [innerKey]: 1,
        'apps/nanocore/src/gone.ts :: old :: sandbox-delete-effect': 1,
        'apps/nanocore/src/runtime/gone.ts :: releaseOld :: sandbox-closeout-decider': 1,
        'apps/nanocore/src/bridge.ts :: createBridge.removedInner :: multi-module-unit': 1,
      },
      D2: {},
    };
    assert.deepEqual(evaluateBaseline(findings, oversized), {
      violations: [],
      shrinkable: 5,
    });

    const baselineFile = join(root, 'baseline.json');
    writeFileSync(baselineFile, `${JSON.stringify(oversized, null, 2)}\n`);
    const shrunkRun = spawnSync(
      process.execPath,
      [script, '--root', root, '--baseline', baselineFile, '--update'],
      { encoding: 'utf8' }
    );
    assert.equal(shrunkRun.status, 0, shrunkRun.stderr);
    const exactBaseline = {
      D1: {
        [factoryKey]: 1,
        [innerKey]: 1,
        [delKey]: 1,
        [closeKey]: 1,
      },
      D2: {},
    };
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), exactBaseline);

    writeFileSync(
      join(root, 'apps/nanocore/src/del.ts'),
      "export function sendDelete() { return ['sandbox.delete', 'sandbox.delete']; }\n"
    );
    writeFileSync(
      join(root, 'apps/nanocore/src/runtime/closer.ts'),
      [
        'export function retireTarget() { return 1; }',
        'export function releaseAdded() { return 2; }',
        '',
      ].join('\n')
    );
    writeFileSync(
      join(root, 'apps/nanocore/src/bridge.ts'),
      [
        'export function createBridge() {',
        '  function innerOne() { return 1; }',
        '  function innerTwo() { return 2; }',
        '  return { innerOne, innerTwo };',
        '}',
        '',
      ].join('\n')
    );

    const redUpdate = spawnSync(
      process.execPath,
      [script, '--root', root, '--baseline', baselineFile, '--update'],
      { encoding: 'utf8' }
    );
    assert.equal(redUpdate.status, 1);
    assert.match(redUpdate.stdout, /del\.ts:1 D1 1 -> 2 use the sandbox-delete-effect owner/);
    assert.match(redUpdate.stdout, /closer\.ts:2 D1 use the sandbox-closeout-decider owner/);
    assert.match(
      redUpdate.stdout,
      /bridge\.ts:3 D1 do not add new units to a multi-module bridge file/
    );
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), exactBaseline);
  });
});
