import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  APP_ENTRYPOINTS,
  analyzeStructure,
  assertNamedPathsExist,
  D4_BAND,
  emptyBaseline,
  evaluateBaseline,
  findMissingBaselinePaths,
  loadStructureRefusals,
  PRIMITIVE_OWNERS,
  shrinkBaseline,
  snapshotBaseline,
} from '../scripts/check-structure.mjs';

const script = fileURLToPath(new URL('../scripts/check-structure.mjs', import.meta.url));

function withTree(files, run) {
  const root = mkdtempSync(join(tmpdir(), 'check-structure-'));
  const entries = Object.hasOwn(files, 'docs/core/module-map.json')
    ? files
    : {
        'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [] })}\n`,
        ...files,
      };
  for (const [rel, text] of Object.entries(entries)) {
    if (text === null) continue;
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
      'apps/nanocore/src/dead.ts': 'export function uncalledExport() { return 2; }\n',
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
      assert.equal(hasKey(findings, 'D8', /dead\.ts :: uncalledExport :: dead-export$/), true);
      assert.deepEqual(evaluateBaseline(findings, emptyBaseline()), {
        violations: [],
        shrinkable: 0,
      });
      const report = spawnSync(process.execPath, [script, '--root', root, '--report'], {
        encoding: 'utf8',
      });
      assert.equal(report.status, 0, report.stderr);
      assert.match(report.stdout, /complexity\.ts:\d+ apps\/nanocore\/src\/complexity\.ts :: deep/);
      assert.match(report.stdout, /D8 dead code candidate/);
      assert.match(report.stdout, /dead\.ts :: uncalledExport :: dead-export/);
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
    'apps/nanocore/src/hosts/nanohost-effect-identity.ts',
  ]);
  const files = {
    'apps/nanocore/src/hosts/nanohost-effect-identity.ts': [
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
      'use the sandbox-delete-effect owner apps/nanocore/src/hosts/nanohost-effect-identity.ts'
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

test('D1 records units in multi-module bridge files and skips single-module or unmapped files', () => {
  const moduleMap = JSON.stringify(
    { version: 2, bridgeFiles: ['apps/nanocore/src/runtime/bridge.ts'] },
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
});

test('Shrink-only baseline evaluation and --update cover sandbox-delete-effect and multi-module-unit without adding or raising keys', () => {
  const moduleMap = JSON.stringify({ version: 2, bridgeFiles: ['apps/nanocore/src/bridge.ts'] });
  const files = {
    'docs/core/module-map.json': `${moduleMap}\n`,
    'apps/nanocore/src/del.ts': "export function sendDelete() { return 'sandbox.delete'; }\n",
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
    const factoryKey = 'apps/nanocore/src/bridge.ts :: createBridge :: multi-module-unit';
    const innerKey = 'apps/nanocore/src/bridge.ts :: createBridge.innerOne :: multi-module-unit';

    const { findings } = analyzeStructure(root);
    assert.equal(findings.D1[delKey]?.value, 1);
    assert.equal(findings.D1[factoryKey]?.value, 1);
    assert.equal(findings.D1[innerKey]?.value, 1);
    assert.equal(
      Object.keys(findings.D1).some((key) => key.endsWith(':: sandbox-closeout-decider')),
      false
    );

    const fromEmpty = evaluateBaseline(findings, emptyBaseline());
    assert.equal(fromEmpty.violations.length, 3);

    const oversized = {
      D1: {
        [delKey]: 3,
        [factoryKey]: 1,
        [innerKey]: 1,
        'apps/nanocore/src/gone.ts :: old :: sandbox-delete-effect': 1,
        'apps/nanocore/src/bridge.ts :: createBridge.removedInner :: multi-module-unit': 1,
      },
      D2: {},
    };
    assert.deepEqual(evaluateBaseline(findings, oversized), {
      violations: [],
      shrinkable: 3,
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
      },
      D2: {},
    };
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), exactBaseline);

    writeFileSync(
      join(root, 'apps/nanocore/src/del.ts'),
      "export function sendDelete() { return ['sandbox.delete', 'sandbox.delete']; }\n"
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
    assert.equal(redUpdate.stdout.includes('sandbox-closeout-decider'), false);
    assert.match(
      redUpdate.stdout,
      /bridge\.ts:3 D1 do not add new units to a multi-module bridge file/
    );
    assert.deepEqual(JSON.parse(readFileSync(baselineFile, 'utf8')), exactBaseline);
  });
});

test('independent structure refusals compose and permit only the named neighbor in scope', () => {
  const owner = 'apps/web/src/owner.ts';
  const retired = 'packages/ui/src/old.ts';
  const host = 'apps/nanohost/src/main.rs';
  const cli = 'skills/openkit-operations.mjs';
  withTree(
    {
      'rules/cli.json': JSON.stringify([
        { scope: [cli], literal: 'function compactInputContract(', allowedModules: [] },
      ]),
      'rules/web.json': JSON.stringify([
        { scope: 'apps/web/src/', symbol: 'oldRoute', allowedModules: [owner] },
        { scope: 'production', file: retired, allowedModules: [] },
      ]),
      'rules/host.json': JSON.stringify([
        { scope: [host], literal: 'old_call()', allowedModules: [] },
      ]),
      [cli]: 'appSchemas.compactInputContract(schema);\n',
      [host]: 'fn main() { old_call(); }',
    },
    (root) => {
      const rules = loadStructureRefusals(join(root, 'rules'));
      rules.checkSource(owner, 'oldRoute();');
      rules.checkSource('apps/web/src/page.tsx', 'oldRouteLink();');
      rules.checkSource('apps/web/src-other/page.tsx', 'oldRoute();');
      assert.throws(
        () => rules.checkSource('apps/web/src/page.tsx', 'oldRoute();'),
        /retired oldRoute/
      );
      assert.throws(() => rules.checkSource(retired, ''), /retired packages\/ui\/src\/old\.ts/);
      assert.throws(() => rules.checkNamed(root), /retired old_call\(\)/);
      writeFileSync(join(root, cli), 'function compactInputContract(schema) { return schema; }\n');
      assert.throws(() => rules.checkNamed(root), /retired function compactInputContract\(/);
      rules.assertScopes();
    }
  );
});

test('a missing or invalid refusal cannot silently shorten the structure check', () => {
  withTree({}, (root) => {
    const dir = join(root, 'rules');
    assert.throws(() => loadStructureRefusals(dir), /ENOENT/);
    mkdirSync(dir);
    assert.throws(() => loadStructureRefusals(dir), /No structure refusals/);
    const path = join(dir, 'bad.json');
    for (const data of ['{', '[]', '[{"scope":"production","symbol":"gone"}]']) {
      writeFileSync(path, data);
      assert.throws(() => loadStructureRefusals(dir), /bad\.json/);
    }
  });
});

// DESIGN.md §11 keeps the review page separate from published Thread presentations.
test('the generative demo cannot restore a separate state resolver', () => {
  for (const name of ['resolveRenderState', 'documentHasUnknown']) {
    withTree(
      { 'apps/web/src/screens/generative/states.ts': `export function ${name}() {}` },
      (root) =>
        assert.throws(() => analyzeStructure(root), /retired generative demo state resolver/)
    );
  }
});

// Workspace exports no longer carry host Git configuration or push records.
for (const [file, source] of [
  ['workspace-archive-history.ts', 'export {};'],
  ['index.ts', 'export const ArchivedGitPushRecordSchema = {};'],
]) {
  test(`production rejects the retired Git archive schema in ${file}`, () => {
    withTree({ [`packages/app-api-schemas/src/${file}`]: source }, (root) => {
      assert.throws(() => analyzeStructure(root), /retired Git archive schema/);
    });
  });
}

// A-GEN-29. A stop during a direct write can leave a partial definition or snapshot.
test('Light App publication rejects writing directly to the final name', () => {
  withTree(
    { 'apps/nanocore/src/generative-kernel/app-db.ts': "const fd = openSync(path, 'wx');" },
    (root) => {
      assert.throws(() => analyzeStructure(root), /direct Light App publication/);
    }
  );
});

// The timestamp limit applies before reserving content, independent of a final Turn record.
test('observation intake rejects sizing a retired final record', () => {
  withTree(
    { 'apps/nanocore/src/history/turn-observation-account.ts': 'lastObservationEnvelope(id, ts);' },
    (root) => {
      assert.throws(() => analyzeStructure(root), /retired observation envelope/);
    }
  );
});

// Core 0019 retires openkit_access_tokens.run_subject_json; historical SQL and migration tests stay outside.
test('NanoCore production and token fixture helper reject retired run-subject identifiers and seal barrel', () => {
  const fixtureHelper = 'apps/nanocore/src/storage/test-support/worker-environment-fixture.ts';
  const tokenRefusalJson = readFileSync(
    new URL('../scripts/structure-refusals/token-run-subject.json', import.meta.url),
    'utf8'
  );
  withTree(
    {
      'rules/token-run-subject.json': tokenRefusalJson,
      'apps/nanocore/drizzle/core/0019_drop_unused_token_run_subject.sql':
        'ALTER TABLE `openkit_access_tokens` DROP COLUMN `run_subject_json`;\n',
      'apps/nanocore/src/storage/database-upgrade-admission.contract.test.ts':
        "export const sql = 'SELECT run_subject_json FROM openkit_access_tokens';\n",
      'apps/nanocore/src/auth/access-token.ts': 'export const prefix = "okt_";\n',
      [fixtureHelper]: 'export const ok = 1;\n',
    },
    (root) => {
      assert.doesNotThrow(() => analyzeStructure(root));
      assert.doesNotThrow(() => loadStructureRefusals(join(root, 'rules')).checkNamed(root));
    }
  );

  for (const identifier of [
    'run_subject_json',
    'runSubject',
    'runSubjectJson',
    'ControlAccessTokenRunSubjectSchema',
  ]) {
    withTree(
      { 'apps/nanocore/src/auth/access-token.ts': `export const retired = '${identifier}';\n` },
      (root) => {
        assert.throws(() => analyzeStructure(root), new RegExp(`retired ${identifier}`));
      }
    );
    withTree(
      {
        'rules/token-run-subject.json': tokenRefusalJson,
        [fixtureHelper]: `export const retired = '${identifier}';\n`,
      },
      (root) => {
        assert.throws(
          () => loadStructureRefusals(join(root, 'rules')).checkNamed(root),
          new RegExp(`retired ${identifier}`)
        );
      }
    );
  }

  withTree({ 'apps/nanocore/src/vault/vault-derived-native.ts': 'export {};\n' }, (root) => {
    assert.throws(
      () => analyzeStructure(root),
      /retired apps\/nanocore\/src\/vault\/vault-derived-native\.ts/
    );
  });
});

// Workspace 0019 retires turn_feedback and records/turn-feedback.jsonl; journal SQL and migration tests stay outside.
test('production rejects retired Turn feedback table, export file, and feedback modules', () => {
  withTree(
    {
      'apps/nanocore/drizzle/workspace/0019_drop_turn_feedback.sql':
        'DROP TABLE `turn_feedback`;\n',
      'apps/nanocore/src/storage/boot-archived-workspace-migration.test.ts':
        "export const sql = 'SELECT * FROM turn_feedback'; export const path = 'records/turn-feedback.jsonl';\n",
      'apps/nanocore/src/history/history-copy.ts': "export const name = 'conversations';\n",
    },
    (root) => {
      assert.doesNotThrow(() => analyzeStructure(root));
    }
  );

  for (const [label, source, pattern] of [
    [
      'turn_feedback table symbol',
      "export const table = 'turn_feedback';\n",
      /retired turn_feedback/,
    ],
    [
      'records/turn-feedback.jsonl export path',
      "export const path = 'records/turn-feedback.jsonl';\n",
      /retired records\/turn-feedback\.jsonl/,
    ],
  ]) {
    withTree({ 'apps/nanocore/src/history/history-copy.ts': source }, (root) => {
      assert.throws(() => analyzeStructure(root), pattern, label);
    });
  }

  for (const retiredFile of [
    'apps/nanocore/src/history/feedback.ts',
    'apps/nanocore/src/storage/schema/turn-feedback.ts',
    'packages/app-api-schemas/src/feedback.ts',
  ]) {
    withTree({ [retiredFile]: 'export {};\n' }, (root) => {
      assert.throws(() => analyzeStructure(root), new RegExp(`retired ${retiredFile}`));
    });
  }
});

test('production rejects retired Web legacy-routes module and legacyTarget helper', () => {
  withTree(
    {
      'apps/web/src/app/routes.tsx': "export const threadRoute = '/w/:workspaceId/t/:threadId';\n",
      'apps/nanocore/src/storage/restore-target.ts': "export const legacyTarget = 'legacy-data';\n",
    },
    (root) => {
      assert.doesNotThrow(() => analyzeStructure(root));
    }
  );

  withTree({ 'apps/web/src/app/legacy-routes.ts': 'export {};\n' }, (root) => {
    assert.throws(() => analyzeStructure(root), /retired apps\/web\/src\/app\/legacy-routes\.ts/);
  });

  withTree(
    { 'apps/web/src/app/routes.tsx': 'export function legacyTarget() { return null; }\n' },
    (root) => {
      assert.throws(() => analyzeStructure(root), /retired legacyTarget/);
    }
  );
});

test('missing docs/core/module-map.json fails closed and names the file and owner', () => {
  withTree(
    {
      'docs/core/module-map.json': null,
      'apps/nanocore/src/a.ts': 'export const a = 1;\n',
    },
    (root) => {
      assert.throws(
        () => analyzeStructure(root),
        (error) => {
          assert.match(error.message, /docs\/core\/module-map\.json/);
          assert.match(error.message, /docs\/core\/module-map\.md/);
          return true;
        }
      );
      const baseline = join(root, 'baseline.json');
      writeFileSync(baseline, `${JSON.stringify(emptyBaseline())}\n`);
      const run = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline], {
        encoding: 'utf8',
      });
      assert.equal(run.status, 1, `expected exit 1, got ${run.status}: ${run.stdout}${run.stderr}`);
      assert.match(run.stderr, /docs\/core\/module-map\.json/);
      assert.match(run.stderr, /docs\/core\/module-map\.md/);
    }
  );
});

test('malformed docs/core/module-map.json fails closed and names the file and owner', () => {
  const malformedCases = [
    ['invalid JSON syntax', '{not-json'],
    ['non-object root', '[]\n'],
    ['missing bridgeFiles array', '{"version": 3}\n'],
    ['non-array bridgeFiles', '{"version": 3, "bridgeFiles": "apps/nanocore/src/a.ts"}\n'],
    ['non-string bridgeFiles entry', '{"version": 3, "bridgeFiles": [123]}\n'],
    ['empty string bridgeFiles entry', '{"version": 3, "bridgeFiles": ["   "]}\n'],
  ];
  for (const [label, content] of malformedCases) {
    withTree(
      {
        'docs/core/module-map.json': content,
        'apps/nanocore/src/a.ts': 'export const a = 1;\n',
      },
      (root) => {
        assert.throws(
          () => analyzeStructure(root),
          (error) => {
            assert.match(error.message, /docs\/core\/module-map\.json/, label);
            assert.match(error.message, /docs\/core\/module-map\.md/, label);
            return true;
          },
          label
        );
        const baseline = join(root, 'baseline.json');
        writeFileSync(baseline, `${JSON.stringify(emptyBaseline())}\n`);
        const run = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline], {
          encoding: 'utf8',
        });
        assert.equal(run.status, 1, `${label}: expected exit 1, got ${run.status}`);
        assert.match(run.stderr, /docs\/core\/module-map\.json/, label);
        assert.match(run.stderr, /docs\/core\/module-map\.md/, label);
      }
    );
  }
});

test('docs/core/module-map.json fails closed when a bridgeFiles entry does not exist on disk', () => {
  withTree(
    {
      'docs/core/module-map.json': `${JSON.stringify({
        version: 3,
        bridgeFiles: ['apps/nanocore/src/renamed-bridge.ts'],
      })}\n`,
      'apps/nanocore/src/a.ts': 'export const a = 1;\n',
    },
    (root) => {
      assert.throws(
        () => analyzeStructure(root),
        (error) => {
          assert.match(error.message, /docs\/core\/module-map\.json/);
          assert.match(error.message, /docs\/core\/module-map\.md/);
          assert.match(error.message, /apps\/nanocore\/src\/renamed-bridge\.ts/);
          return true;
        }
      );
      const baseline = join(root, 'baseline.json');
      writeFileSync(baseline, `${JSON.stringify(emptyBaseline())}\n`);
      const run = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline], {
        encoding: 'utf8',
      });
      assert.equal(run.status, 1);
      assert.match(run.stderr, /docs\/core\/module-map\.json/);
      assert.match(run.stderr, /docs\/core\/module-map\.md/);
      assert.match(run.stderr, /apps\/nanocore\/src\/renamed-bridge\.ts/);
    }
  );
});

test('docs/core/module-map.json fails closed when a bridgeFiles entry is not in plain scanned path form', () => {
  const nonPlainCases = [
    ['leading dot-slash', './apps/nanocore/src/bridge.ts'],
    ['double slash', 'apps/nanocore//src/bridge.ts'],
    ['dot-dot segment', 'apps/nanocore/src/../src/bridge.ts'],
  ];
  for (const [label, entry] of nonPlainCases) {
    withTree(
      {
        'docs/core/module-map.json': `${JSON.stringify({ version: 3, bridgeFiles: [entry] })}\n`,
        'apps/nanocore/src/bridge.ts': 'export function topBridgeFn() { return 1; }\n',
      },
      (root) => {
        assert.throws(
          () => analyzeStructure(root),
          (error) => {
            assert.match(error.message, /docs\/core\/module-map\.json/, label);
            assert.match(error.message, /docs\/core\/module-map\.md/, label);
            assert.ok(error.message.includes(entry), `${label}: ${error.message}`);
            return true;
          },
          label
        );
        const baseline = join(root, 'baseline.json');
        writeFileSync(baseline, `${JSON.stringify(emptyBaseline())}\n`);
        const run = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline], {
          encoding: 'utf8',
        });
        assert.equal(run.status, 1, `${label}: expected exit 1, got ${run.status}`);
        assert.match(run.stderr, /docs\/core\/module-map\.json/, label);
        assert.match(run.stderr, /docs\/core\/module-map\.md/, label);
      }
    );
  }
});

test('D8 reports uncalled exports (including test-only) while respecting callers, type references, and entries', () => {
  const files = {
    'packages/protocol/package.json': JSON.stringify({
      name: '@openkit/protocol',
      exports: { '.': { default: './dist/index.js' } },
    }),
    'packages/protocol/src/index.ts': "export * from './helpers.js';\n",
    'packages/protocol/src/helpers.ts': [
      'export function usedViaPackage() { return 1; }',
      'export function unusedEvenThroughBarrel() { return 2; }',
      'export type TypeOnlyExport = { id: string };',
      '',
    ].join('\n'),
    'apps/nanocore/package.json': JSON.stringify({
      name: '@openkit/nanocore',
      bin: { 'openkit-operator': 'dist/openkit-operator.js' },
    }),
    'apps/nanocore/src/index.ts': [
      "import { usedViaPackage } from '@openkit/protocol';",
      "import { usedByProd, usedViaNs } from './lib.js';",
      "import type { usedByTypeRef } from './lib.js';",
      "import * as ns from './ns-target.js';",
      "const workerUrl = new URL('./bg-worker.js', import.meta.url);",
      'export type RefCheck = typeof usedByTypeRef;',
      'export function startServer() { return [usedViaPackage(), usedByProd(), usedViaNs, ns.picked(), workerUrl]; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/openkit-operator.ts': 'export function runCli() { return 0; }\n',
    'apps/nanocore/src/bg-worker.ts': 'export function workerEntry() { return 1; }\n',
    'apps/nanocore/vitest.config.ts': 'export default { test: {} };\n',
    'apps/nanocore/src/ns-target.ts': [
      'export function picked() { return 1; }',
      'export function notPicked() { return 2; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/lib.ts': [
      'export function usedByProd() { return usedInternally(); }',
      'export const usedViaNs = 42;',
      'export const usedByTypeRef = { ok: true };',
      'export function usedInternally() { return 1; }',
      'export function testOnlyExport() { return 2; }',
      'export function completelyDeadExport() { return completelyDeadExport(); }',
      'export function usedByRepoScript() { return 3; }',
      '',
    ].join('\n'),
    'apps/nanocore/src/lib.test.ts': [
      "import { testOnlyExport } from './lib.js';",
      'testOnlyExport();',
      '',
    ].join('\n'),
    'scripts/consumer.mjs': [
      "import { usedByRepoScript } from '../apps/nanocore/src/lib.js';",
      'console.log(usedByRepoScript());',
      '',
    ].join('\n'),
  };
  withTree(files, (root) => {
    const { findings } = analyzeStructure(root);
    assert.equal(
      hasKey(findings, 'D8', /helpers\.ts :: unusedEvenThroughBarrel :: dead-export$/),
      true
    );
    assert.equal(hasKey(findings, 'D8', /helpers\.ts :: usedViaPackage ::/), false);
    assert.equal(hasKey(findings, 'D8', /helpers\.ts :: TypeOnlyExport ::/), false);
    assert.equal(hasKey(findings, 'D8', /index\.ts :: startServer ::/), false);
    assert.equal(hasKey(findings, 'D8', /openkit-operator\.ts :: runCli ::/), false);
    assert.equal(hasKey(findings, 'D8', /bg-worker\.ts :: workerEntry ::/), false);
    assert.equal(hasKey(findings, 'D8', /vitest\.config\.ts :: default ::/), false);
    assert.equal(hasKey(findings, 'D8', /ns-target\.ts :: picked ::/), false);
    assert.equal(hasKey(findings, 'D8', /ns-target\.ts :: notPicked :: dead-export$/), true);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: usedByProd ::/), false);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: usedViaNs ::/), false);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: usedByTypeRef ::/), false);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: usedInternally ::/), false);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: usedByRepoScript ::/), false);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: testOnlyExport :: dead-export$/), true);
    assert.equal(hasKey(findings, 'D8', /lib\.ts :: completelyDeadExport :: dead-export$/), true);
  });

  // Malformed workspace package.json fails closed naming the manifest.
  withTree(
    {
      'packages/broken/package.json': '{not-json',
      'packages/broken/src/a.ts': 'export const a = 1;\n',
    },
    (root) => {
      assert.throws(() => analyzeStructure(root), /packages\/broken\/package\.json/);
    }
  );

  // Unparseable consumer script in scripts/ is reported in parseErrors.
  withTree(
    {
      'apps/nanocore/src/a.ts': 'export const a = 1;\n',
      'scripts/broken-consumer.mjs': 'import { a from "../apps/nanocore/src/a.js";\n',
    },
    (root) => {
      const { parseErrors } = analyzeStructure(root);
      assert.ok(parseErrors.includes('scripts/broken-consumer.mjs'));
    }
  );
});

test('named owner, entrypoint, and baseline file paths fail closed when missing on disk', () => {
  const requiredFiles = {};
  for (const files of Object.values(PRIMITIVE_OWNERS)) {
    for (const rel of files) requiredFiles[rel] = 'export const ok = 1;\n';
  }
  for (const rel of APP_ENTRYPOINTS) requiredFiles[rel] = 'export const entry = 1;\n';

  withTree(requiredFiles, (root) => {
    assert.doesNotThrow(() => assertNamedPathsExist(root));
    const missingOwner = {
      ...PRIMITIVE_OWNERS,
      'sandbox-delete-effect': ['apps/nanocore/src/moved/missing-owner.ts'],
    };
    assert.throws(
      () => assertNamedPathsExist(root, missingOwner, APP_ENTRYPOINTS),
      /PRIMITIVE_OWNERS\[sandbox-delete-effect\]: apps\/nanocore\/src\/moved\/missing-owner\.ts/
    );
    assert.throws(
      () =>
        assertNamedPathsExist(
          root,
          PRIMITIVE_OWNERS,
          new Set(['apps/nanocore/src/missing-entry.ts'])
        ),
      /APP_ENTRYPOINTS: apps\/nanocore\/src\/missing-entry\.ts/
    );
  });

  withTree({ 'apps/nanocore/src/a.ts': 'export const a = 1;\n' }, (root) => {
    const baseline = join(root, 'baseline.json');
    writeFileSync(baseline, `${JSON.stringify(emptyBaseline())}\n`);
    const missingNamedRun = spawnSync(
      process.execPath,
      [script, '--root', root, '--baseline', baseline, '--check-named-paths'],
      { encoding: 'utf8' }
    );
    assert.equal(missingNamedRun.status, 1);
    assert.match(missingNamedRun.stderr, /PRIMITIVE_OWNERS\[/);

    const staleBaseline = {
      D1: { 'apps/nanocore/src/moved-away.ts :: fn :: canonical-json': 1 },
      D2: { 'apps/nanocore/src/a.ts -> apps/nanocore/src/gone-edge.ts': 1 },
    };
    assert.deepEqual(findMissingBaselinePaths(root, staleBaseline), [
      'D1 apps/nanocore/src/moved-away.ts',
      'D2 apps/nanocore/src/gone-edge.ts',
    ]);
    writeFileSync(baseline, `${JSON.stringify(staleBaseline)}\n`);
    const staleRun = spawnSync(process.execPath, [script, '--root', root, '--baseline', baseline], {
      encoding: 'utf8',
    });
    assert.equal(staleRun.status, 1);
    assert.match(staleRun.stderr, /D1 apps\/nanocore\/src\/moved-away\.ts/);
    assert.match(staleRun.stderr, /D2 apps\/nanocore\/src\/gone-edge\.ts/);

    const updated = spawnSync(
      process.execPath,
      [script, '--root', root, '--baseline', baseline, '--update'],
      { encoding: 'utf8' }
    );
    assert.equal(updated.status, 0, updated.stderr);
    assert.deepEqual(JSON.parse(readFileSync(baseline, 'utf8')), emptyBaseline());
  });
});

const core = 'apps/nanocore/src';
const vaultModule = { directories: ['vault'], entries: ['vault/grants.ts'], uses: [] };
const workspaceModule = { directories: ['workspace'], uses: ['vault'] };

function entryTree(modules = { vault: vaultModule, workspace: workspaceModule }) {
  return {
    'docs/core/module-map.json': JSON.stringify({ version: 5, bridgeFiles: [], modules }),
    [`${core}/composition/modules.ts`]: [
      "import { createVaultModule } from './vault.js';",
      "import { createWorkspaceModule } from './workspace.js';",
      'export const modules = [createVaultModule(), createWorkspaceModule()];',
    ].join('\n'),
    [`${core}/composition/vault.ts`]: 'export function createVaultModule() {}',
    [`${core}/composition/workspace.ts`]: 'export function createWorkspaceModule() {}',
    [`${core}/vault/grants.ts`]: 'export interface Grant {}',
    [`${core}/vault/vault-storage.ts`]: 'export interface Secret {} export const read = () => 1;',
    [`${core}/workspace/export-service.ts`]: "import type { Grant } from '../vault/grants.js';",
  };
}

test('module entries admit owner siblings and fixed callers, and report unchecked owners', () => {
  const internal = "import '../vault/vault-storage.js';";
  withTree(
    {
      ...entryTree({
        vault: { ...vaultModule, directories: ['vault', 'keys'] },
        workspace: workspaceModule,
      }),
      [`${core}/keys/key.ts`]: internal,
      [`${core}/composition/vault.ts`]: internal,
      [`${core}/storage-worker-entry.ts`]: "import './vault/vault-storage.js';",
      [`${core}/workspace-record-families.ts`]: "import './vault/vault-copy.js';",
      [`${core}/vault/vault-copy.ts`]: '',
      [`${core}/workspace/internal.test.ts`]: internal,
      [`${core}/workspace/internal.test-d.ts`]: internal,
      [`${core}/workspace/private.ts`]: '',
      [`${core}/caller.ts`]: "import './workspace/private.js';",
      'baseline.json': JSON.stringify(emptyBaseline()),
    },
    (root) => {
      const run = spawnSync(
        process.execPath,
        [script, '--root', root, '--baseline', join(root, 'baseline.json')],
        { encoding: 'utf8' }
      );
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /not checked yet: workspace/);
    }
  );
});

test('module entries reject private imports and name the caller, target and allowed entries', () => {
  for (const statement of [
    "import { read } from '../vault/vault-storage.js';",
    "import type { Secret } from '../vault/vault-storage.js';",
    "export type { Secret } from '../vault/vault-storage.js';",
    "type Secret = import('../vault/vault-storage.js').Secret;",
    "declare function use(input: import('../vault/vault-storage.js').Secret): void;",
    "export * from '../vault/vault-storage.js';",
    "void import('../vault/vault-storage.js');",
    "const storage = require('../vault/vault-storage.js');",
  ]) {
    withTree({ ...entryTree(), [`${core}/workspace/caller.ts`]: statement }, (root) => {
      assert.throws(
        () => analyzeStructure(root),
        /workspace\/caller\.ts.*vault\/vault-storage\.ts.*vault\/grants\.ts/,
        statement
      );
    });
  }
});

test('module entries limit composition and copy access and require an external caller', () => {
  const internal = "import '../vault/vault-storage.js';";
  for (const [caller, statement, expected] of [
    ['composition/workspace.ts', internal, /workspace\.ts.*vault-storage/],
    [
      'workspace-record-families.ts',
      "import './vault/vault-storage.js';",
      /families\.ts.*vault-storage/,
    ],
    ['workspace/export-service.ts', '', /unused.*grants\.ts/],
  ]) {
    withTree(
      {
        ...entryTree(),
        [`${core}/composition/vault.ts`]: "import '../vault/grants.js';",
        [`${core}/vault/own.ts`]: "import './grants.js';",
        [`${core}/${caller}`]: statement,
      },
      (root) => assert.throws(() => analyzeStructure(root), expected)
    );
  }
});

test('module declarations require a running owner and plain production paths', () => {
  for (const [vault, expected] of [
    [{ directories: ['missing'] }, /directory.*missing/],
    [{ directories: ['./vault'] }, /directory.*vault/],
    [{ directories: ['vault', 'vault'] }, /duplicate directory.*vault/],
    [{ entries: ['vault/missing.ts'] }, /entry.*missing/],
    [{ entries: ['vault/../vault/grants.ts'] }, /entry.*grants/],
    [{ entries: ['workspace/export-service.ts'] }, /entry.*export-service/],
    [{ entries: ['vault/vault-storage.ts'] }, /entry.*vault-storage/],
    [{ entries: ['vault/keys-backend.ts'] }, /entry.*keys-backend/],
    [{ entries: ['vault/barrel.ts'] }, /only forwards/],
    [{ entries: ['vault/grants.ts', 'vault/grants.ts'] }, /duplicate entry of vault/],
  ]) {
    withTree(
      {
        ...entryTree({ vault: { ...vaultModule, ...vault }, workspace: workspaceModule }),
        [`${core}/vault/barrel.ts`]: "export * from './vault-storage.js';",
        [`${core}/vault/keys-backend.ts`]: 'export const keys = [];',
      },
      (root) => assert.throws(() => analyzeStructure(root), expected)
    );
  }
  withTree(entryTree({ vault: vaultModule, missing: workspaceModule }), (root) =>
    assert.throws(() => analyzeStructure(root), /unknown composition owner: missing/)
  );
});

test('a module lists exactly the owners that it uses', () => {
  const withUses = (uses, more = {}) => ({
    ...entryTree({ vault: vaultModule, workspace: { ...workspaceModule, uses }, ...more.modules }),
    ...more.files,
  });
  withTree(withUses(['vault']), (root) => assert.doesNotThrow(() => analyzeStructure(root)));
  withTree(withUses([]), (root) =>
    assert.throws(
      () => analyzeStructure(root),
      /workspace does not list vault under uses.*workspace\/export-service\.ts:1/
    )
  );
  withTree(withUses(['vault', 'entry']), (root) =>
    assert.throws(() => analyzeStructure(root), /workspace no longer uses entry/)
  );
  // The shared directories are open to everybody, and name the owners that they use themselves.
  const storage = {
    [`${core}/storage/engine.ts`]: "import '../vault/grants.js';",
    [`${core}/workspace/stored.ts`]: "import '../storage/engine.js';",
  };
  withTree(
    withUses(['vault'], {
      modules: { storage: { directories: ['storage'], uses: ['vault'] } },
      files: storage,
    }),
    (root) => assert.doesNotThrow(() => analyzeStructure(root))
  );
  withTree(
    withUses(['vault'], {
      modules: { storage: { directories: ['storage'], uses: [] } },
      files: storage,
    }),
    (root) => assert.throws(() => analyzeStructure(root), /storage does not list vault/)
  );
  withTree(withUses(['vault'], { files: { [`${core}/stray/a.ts`]: '' } }), (root) =>
    assert.throws(() => analyzeStructure(root), /directories without a module: stray/)
  );
});

test('module entries hold for production code outside the source directory of NanoCore', () => {
  const outside = ['apps/nanocore/drizzle.config.ts', 'apps/web/src/vault/sample.ts'];
  for (const caller of outside) {
    const source = (file) =>
      `import type {} from '${caller.includes('web') ? '../../../nanocore/src' : './src'}/${file}.js';`;
    withTree({ ...entryTree(), [caller]: source('vault/vault-storage') }, (root) =>
      assert.throws(
        () => analyzeStructure(root),
        (error) =>
          error.message.includes(`${caller}:1 imports private`) &&
          error.message.includes('vault/vault-storage.ts')
      )
    );
    // The only caller of an entry may sit outside. It has no list of used modules.
    const modules = { vault: vaultModule, workspace: { directories: ['workspace'], uses: [] } };
    withTree(
      {
        ...entryTree(modules),
        [`${core}/workspace/export-service.ts`]: '',
        [caller]: source('vault/grants'),
      },
      (root) => {
        const { moduleEdges } = analyzeStructure(root);
        assert.deepEqual(
          moduleEdges.filter(({ to }) => to === 'vault/grants.ts').map(({ from }) => from),
          [caller]
        );
      }
    );
  }
});

test('the name of an owner does not stand in for a directory in the map', () => {
  const modules = {
    vault: { ...vaultModule, directories: ['keys'], entries: ['keys/grants.ts'] },
    workspace: workspaceModule,
  };
  const tree = {
    ...entryTree(modules),
    [`${core}/keys/grants.ts`]: 'export interface Grant {}',
    [`${core}/workspace/export-service.ts`]: "import type { Grant } from '../keys/grants.js';",
  };
  withTree(tree, (root) =>
    assert.throws(() => analyzeStructure(root), /directories without a module: vault/)
  );
});

test('--users names every file that uses a file or a directory from outside', () => {
  withTree({ ...entryTree(), 'baseline.json': JSON.stringify(emptyBaseline()) }, (root) => {
    for (const path of [`${core}/vault/grants.ts`, 'vault']) {
      const run = spawnSync(
        process.execPath,
        [script, '--root', root, '--baseline', join(root, 'baseline.json'), '--users', path],
        { encoding: 'utf8' }
      );
      assert.equal(run.status, 0, run.stderr);
      assert.match(run.stdout, /workspace\/export-service\.ts:1 uses vault\/grants\.ts/);
    }
  });
});

test('module entries keep a checked owner private even with no public entries', () => {
  const caller = { [`${core}/workspace/caller.ts`]: "import '../vault/vault-storage.js';" };
  withTree({ ...entryTree({}), ...caller }, (root) => {
    assert.deepEqual(analyzeStructure(root).uncheckedOwners, ['vault', 'workspace']);
  });
  withTree(
    {
      ...entryTree({
        vault: { ...vaultModule, entries: [] },
        workspace: workspaceModule,
      }),
      ...caller,
      [`${core}/workspace/export-service.ts`]: '',
    },
    (root) =>
      assert.throws(() => analyzeStructure(root), /caller\.ts.*vault-storage.*entries: none/)
  );
});

for (const [kind, statement] of [
  ['named', "import { read } from './vault-storage.js'; export default read;"],
  ['namespace', "import * as calls from './vault-storage.js'; export default calls;"],
  ['implementation', "import { read } from './vault-storage.js'; export default () => read() > 0;"],
]) {
  test(`module entry default export: ${kind}`, () => {
    withTree(
      {
        ...entryTree(),
        [`${core}/vault/grants.ts`]: statement,
        [`${core}/workspace/export-service.ts`]: "import grants from '../vault/grants.js';",
      },
      (root) => {
        if (kind === 'implementation') assert.doesNotThrow(() => analyzeStructure(root));
        else
          assert.throws(() => analyzeStructure(root), /only forwards exports: .*vault\/grants\.ts/);
      }
    );
  });
}

test('Goal record boundary rejects private goals/* imports and raw Goal reads outside goals/', () => {
  const goalMap = {
    version: 5,
    bridgeFiles: [],
    modules: {
      goals: { directories: ['goals'], entries: ['goals/index.ts'], uses: [] },
      execution: { directories: ['runtime'], uses: ['goals'] },
      storage: { directories: ['storage'], uses: [] },
    },
  };
  const baseTree = {
    'docs/core/module-map.json': JSON.stringify(goalMap),
    [`${core}/composition/modules.ts`]: [
      "import { createGoalsModule } from './goals.js';",
      "import { createExecutionModule } from './execution.js';",
      'export const modules = [createGoalsModule(), createExecutionModule()];',
    ].join('\n'),
    [`${core}/composition/execution.ts`]: 'export function createExecutionModule() {}',
    [`${core}/composition/goals.ts`]: 'export function createGoalsModule() {}',
    [`${core}/goals/index.ts`]:
      "import { projectGoalInTx } from './goal-reader.js'; export function readProjectedGoal() { return projectGoalInTx(); }",
    [`${core}/goals/goal-reader.ts`]: 'export function projectGoalInTx() { return null; }',
    [`${core}/goals/goal-cards.ts`]: 'export function readCards() { return []; }',
    [`${core}/storage/lifecycle-bindings-agents.ts`]:
      'export function readGoal() { return null; } export function readGoalOfThread() { return null; }',
    [`${core}/runtime/ok-caller.ts`]:
      "import { readProjectedGoal } from '../goals/index.js'; export const ok = readProjectedGoal;",
  };

  withTree(baseTree, (root) => {
    assert.doesNotThrow(() => analyzeStructure(root));
  });

  for (const [label, code, pattern] of [
    [
      'private goals/goal-reader import',
      "import { projectGoalInTx } from '../goals/goal-reader.js'; export const bad = projectGoalInTx;",
      /runtime\/bad\.ts.*goals\/goal-reader\.ts.*goals\/index\.ts/,
    ],
    [
      'private goals/goal-cards import',
      "import { readCards } from '../goals/goal-cards.js'; export const bad = readCards;",
      /runtime\/bad\.ts.*goals\/goal-cards\.ts.*goals\/index\.ts/,
    ],
    [
      'raw readGoal import outside goals/',
      "import { readGoal } from '../storage/lifecycle-bindings-agents.js'; export const bad = readGoal;",
      /Goal record boundary: .*runtime\/bad\.ts.*imports raw readGoal outside goals\//,
    ],
    [
      'raw readGoalOfThread import outside goals/',
      "import { readGoalOfThread } from '../storage/lifecycle-bindings-agents.js'; export const bad = readGoalOfThread;",
      /Goal record boundary: .*runtime\/bad\.ts.*imports raw readGoalOfThread outside goals\//,
    ],
    [
      'raw SQL against goals table outside goals/',
      "export const bad = 'SELECT goal_id FROM goals WHERE thread_id = ?';",
      /Goal record boundary: .*runtime\/bad\.ts.*queries raw Goal tables outside goals\//,
    ],
    [
      'raw SQL against goal_cards table outside goals/',
      'export const bad = `SELECT * FROM goal_cards WHERE goal_id = ?`;',
      /Goal record boundary: .*runtime\/bad\.ts.*queries raw Goal tables outside goals\//,
    ],
  ]) {
    withTree({ ...baseTree, [`${core}/runtime/bad.ts`]: code }, (root) => {
      assert.throws(() => analyzeStructure(root), pattern, label);
    });
  }
});

const previewPath = `${core}/capability/mcp-discovery-preview.ts`;
const claimOwnerPath = `${core}/vault/vault-claim.ts`;
const sharedOpenerPath = `${core}/runtime/team-tool-credentials.ts`;

function structureRefusal(root) {
  try {
    return { refused: false, text: JSON.stringify(analyzeStructure(root).findings) };
  } catch (error) {
    return { refused: true, text: String(error?.message ?? error) };
  }
}

function assertStructureRefuses(root, pattern, label) {
  const outcome = structureRefusal(root);
  assert.equal(outcome.refused || pattern.test(outcome.text), true, `${label}: ${outcome.text}`);
  assert.match(outcome.text, pattern, label);
}

const claimOwner = [
  'export async function claimVaultValue() { return null; }',
  'export async function recordVaultUseDeliveredOffMain() {}',
  '',
].join('\n');

test('refuses retired preview opener forms and direct Vault claim use outside the shared opener', () => {
  const allowed = {
    [claimOwnerPath]: claimOwner,
    [sharedOpenerPath]: [
      "import { claimVaultValue, recordVaultUseDeliveredOffMain } from '../vault/vault-claim.js';",
      'export async function openClaimedVaultGrants() {',
      '  await claimVaultValue();',
      '  await recordVaultUseDeliveredOffMain();',
      '}',
      '',
    ].join('\n'),
    [`${core}/runtime/worker-secrets.ts`]: [
      "import { claimVaultValue } from '../vault/vault-claim.js';",
      'export async function openWorkerSecret() { return claimVaultValue(); }',
      '',
    ].join('\n'),
    [`${core}/providers/vault-credential-resolver.ts`]: [
      "import { claimVaultValue } from '../vault/vault-claim.js';",
      'export async function resolveProviderCredential() { return claimVaultValue(); }',
      '',
    ].join('\n'),
    [previewPath]: [
      "import { recordServerAuditEvent } from '../audit-events.js';",
      'export async function previewMcpDiscovery() {',
      "  await recordServerAuditEvent('administration.mcp-discovery-preview');",
      '}',
      '',
    ].join('\n'),
    [`${core}/audit-events.ts`]: 'export async function recordServerAuditEvent() {}\n',
  };

  withTree(allowed, (root) => {
    assert.doesNotThrow(() => analyzeStructure(root));
  });

  const retired = [
    [
      'preview defines assertCurrentInjections',
      {
        ...allowed,
        [previewPath]: [
          'export async function previewMcpDiscovery() {}',
          'async function assertCurrentInjections() {}',
          '',
        ].join('\n'),
      },
      /mcp-discovery-preview\.ts.*assertCurrentInjections|assertCurrentInjections.*mcp-discovery-preview/,
    ],
    [
      'preview defines materialChanged',
      {
        ...allowed,
        [previewPath]: [
          'export async function previewMcpDiscovery() {}',
          'function materialChanged() { return new Error("changed"); }',
          '',
        ].join('\n'),
      },
      /mcp-discovery-preview\.ts.*materialChanged|materialChanged.*mcp-discovery-preview/,
    ],
    [
      'preview imports claimVaultValue',
      {
        ...allowed,
        [previewPath]: [
          "import { claimVaultValue } from '../vault/vault-claim.js';",
          'export async function previewMcpDiscovery() { return claimVaultValue(); }',
          '',
        ].join('\n'),
      },
      /mcp-discovery-preview\.ts.*claimVaultValue|claimVaultValue.*mcp-discovery-preview/,
    ],
    [
      'preview imports claimVaultValue under an alias',
      {
        ...allowed,
        [previewPath]: [
          "import { claimVaultValue as openPreviewClaim } from '../vault/vault-claim.js';",
          'export async function previewMcpDiscovery() { return openPreviewClaim(); }',
          '',
        ].join('\n'),
      },
      /mcp-discovery-preview\.ts.*claimVaultValue|claimVaultValue.*mcp-discovery-preview|openPreviewClaim/,
    ],
    [
      'preview calls recordVaultUseDeliveredOffMain',
      {
        ...allowed,
        [previewPath]: [
          "import { recordVaultUseDeliveredOffMain } from '../vault/vault-claim.js';",
          'export async function previewMcpDiscovery() { await recordVaultUseDeliveredOffMain(); }',
          '',
        ].join('\n'),
      },
      /mcp-discovery-preview\.ts.*recordVaultUseDeliveredOffMain|recordVaultUseDeliveredOffMain.*mcp-discovery-preview/,
    ],
    [
      'preview calls claimVaultValue without a named import',
      {
        ...allowed,
        [previewPath]: [
          "import * as vaultClaim from '../vault/vault-claim.js';",
          'export async function previewMcpDiscovery() { return vaultClaim.claimVaultValue(); }',
          '',
        ].join('\n'),
      },
      /mcp-discovery-preview\.ts.*claimVaultValue|claimVaultValue.*mcp-discovery-preview/,
    ],
    [
      'MCP gateway claims Vault material outside the shared opener',
      {
        ...allowed,
        [`${core}/capability/worker-mcp-gateway.ts`]: [
          "import { claimVaultValue } from '../vault/vault-claim.js';",
          'export async function openGatewayCredential() { return claimVaultValue(); }',
          '',
        ].join('\n'),
      },
      /worker-mcp-gateway\.ts.*claimVaultValue|claimVaultValue.*worker-mcp-gateway/,
    ],
  ];

  for (const [label, files, pattern] of retired) {
    withTree(files, (root) => {
      assertStructureRefuses(root, pattern, label);
    });
  }
});

test('Web changes and their request identities go through the visit owner', () => {
  const read = "client.operations['workspace.list']({});";
  const write = "client.operations['thread.archive']({workspaceId, threadId});";
  const calls = [
    write,
    "client.operations['thread.archive']({workspaceId, threadId, requestId});",
    'const send = client.operations[operation]; send(input);',
    'client.conversationFiles.submit(input, files);',
    'client.artifactFiles.import(input, file);',
    'client.auth.email.updateDisplayName(input);',
    'const ops = client.operations; ops[key](input);',
    'createRequestId();',
  ];
  const screen = 'apps/web/src/app/page.tsx';
  const files = {
    'packages/protocol/src/operations.ts': `export const OPERATION_METADATA = deepFreeze({
      'workspace.list': { mutating: false }, 'thread.archive': { mutating: true }
    });`,
    'apps/web/src/app/sent-change.ts': calls.join('\n'),
    [screen]: read,
  };
  const inspect = (body) =>
    withTree({ ...files, [screen]: body }, (root) => analyzeStructure(root).findings);
  const clean = inspect(read);
  assert.deepEqual(clean.D1, {});
  for (const call of calls) {
    const findings = inspect(call);
    assert.equal(evaluateBaseline(findings, emptyBaseline()).violations.length, 1, call);
    const previous = snapshotBaseline(findings);
    assert.equal(evaluateBaseline(inspect(call + call), previous).violations.length, 1);
    assert.deepEqual(shrinkBaseline(previous, clean), emptyBaseline());
  }
});

test('Web write definitions leave proof of the result to the visit', () => {
  const path = 'apps/web/src/screens/notes/data.ts';
  const inspect = (body) =>
    withTree({ [path]: body }, (root) => analyzeStructure(root).findings.D1);
  const retired = [
    ['readProjection', 'readProjection(cache, key);'],
    ['fetchProjection', "import { fetchProjection as load } from './reads'; load(cache, key);"],
    ['answerIsRead', 'defineForm()({ answerIsRead: true });'],
    ['creates', 'const create = defineForm(); const spec = { creates: true }; create(spec);'],
    ['refresh', 'const refresh = async () => {}; defineForm()({ refresh });'],
    ['answerIsRead', "changes.send({ ['answerIsRead']: reply => !!reply });"],
    ['refresh', 'const base = { refresh: update }; defineForm()({ ...base, result: key });'],
  ];
  for (const name of ['setQueryData', 'setQueriesData']) {
    retired.push(
      [name, `defineForm()({ related: cache => cache.${name}(key, value) });`],
      [
        name,
        `function update() { cache.${name}(key, value); } changes.send({ confirmed: update });`,
      ]
    );
  }
  for (const [name, body] of retired) {
    assert.ok(Object.hasOwn(inspect(body), `${path} :: ${name} :: web-change`), body);
  }
  const allowed = [
    'cache.setQueryData(key, value); cache.setQueriesData(filter, update);',
    'const refresh = () => cache.fetchQuery(options); refresh();',
    'defineForm()({ result: key, related: () => cache.refetchQueries(filter) });',
  ].join('\n');
  assert.deepEqual(inspect(allowed), {});
  const fixture = retired.map(([, body]) => body).join('\n');
  withTree({ 'apps/web/src/screens/notes/data.test.ts': fixture }, (root) => {
    assert.deepEqual(analyzeStructure(root).findings.D1, {});
  });
});

// A-web-late-answer-D1
test('only the visit decides whether a saved change belongs to the press that still waits', () => {
  const page = 'apps/web/src/screens/notes/page.tsx';
  const inspect = (body, path = page) =>
    withTree({ [path]: body }, (root) => analyzeStructure(root).findings.D1);
  const retired = [
    ['completedRequestId', '<Composer completedRequestId={id} />;'],
    ['completedRequestId', 'function Composer({ completedRequestId }) { clear(); }'],
    ['completedRequestId', 'const props = { completedRequestId: id }; <Composer {...props} />;'],
    ['confirmed-request', "const id = state?.phase === 'confirmed' ? state.requestId : undefined;"],
    [
      'confirmed-request',
      "const id = state.phase === 'confirmed' && state.operation === kind ? state.requestId : null;",
    ],
    ['confirmed-request', "const id = state.phase !== 'confirmed' ? undefined : state.requestId;"],
    [
      'confirmed-request',
      "const { phase, requestId } = state; const id = phase === 'confirmed' ? requestId : '';",
    ],
  ];
  for (const [name, body] of retired) {
    assert.deepEqual(Object.keys(inspect(body)), [`${page} :: ${name} :: web-change`], body);
  }
  const allowed = [
    "const notice = state?.phase === 'confirmed' ? <p>Saved.</p> : null;",
    "const status = state.phase === 'confirmed' ? 'success' : 'error';",
    "if (state.phase === 'confirmed') show(state);",
    "const refused = state.phase === 'refused' ? state.requestId : undefined;",
    'const request = state.requestId;',
  ].join('\n');
  assert.deepEqual(inspect(allowed), {});
  const fixture = retired.map(([, body]) => `{ ${body} }`).join('\n');
  for (const path of [
    'apps/web/src/app/sent-change.ts',
    'apps/web/src/screens/notes/page.test.tsx',
    'apps/web/src/test/page.tsx',
  ]) {
    const source = path.endsWith('.ts') ? fixture.replaceAll(/<Composer.*\/>;/g, '') : fixture;
    assert.deepEqual(inspect(source, path), {}, path);
  }
});

test('only the seven session commands bypass the visit owner, only in account/session.ts', () => {
  const session = 'apps/web/src/screens/account/session.ts';
  const page = 'apps/web/src/screens/account/page.tsx';
  const commands = [
    "client.operations['bootstrap.consume'](input);",
    'client.auth.email.signIn(input);',
    'client.auth.email.signUp(input);',
    'client.auth.email.signOut();',
    'client.auth.email.completeRegistration(input);',
    'client.auth.email.changePassword(input);',
    'client.auth.email.updateDisplayName(input);',
  ].join('\n');
  const other = "client.operations['thread.archive'](input);";
  for (const [path, calls, reported] of [
    [session, commands, []],
    [session, other, ['thread.archive']],
    [
      page,
      commands,
      [
        'bootstrap.consume',
        'auth.signIn',
        'auth.signUp',
        'auth.signOut',
        'auth.completeRegistration',
        'auth.changePassword',
        'auth.updateDisplayName',
      ],
    ],
  ]) {
    withTree(
      {
        'packages/protocol/src/operations.ts': `export const OPERATION_METADATA = deepFreeze({
        'bootstrap.consume': { mutating: true }, 'thread.archive': { mutating: true }
      });`,
        [path]: calls,
      },
      (root) => {
        const { D1 } = analyzeStructure(root).findings;
        assert.deepEqual(
          Object.keys(D1).sort(),
          reported.map((name) => `${path} :: ${name} :: web-change`).sort()
        );
      }
    );
  }
});
