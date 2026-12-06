import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateLifecycleContract } from '../scripts/check-lifecycle-contract.mjs';
import { checkWorkspaceLifecycleWriters } from '../scripts/check-workspace-lifecycle-writers.mjs';

const source = new URL('../docs/core/lifecycle-contract.json', import.meta.url);
const contract = JSON.parse(readFileSync(source, 'utf8'));

test('the canonical table yields its declared census', () => {
  assert.deepEqual(validateLifecycleContract(contract), contract.counts);
});

test('the Workspace write map rejects an unmapped schema-qualified writer', () => {
  for (const table of [
    'workspace_registry',
    'main.workspace_registry',
    '"main"."WORKSPACE_REGISTRY"',
    '[main] . [workspace_registry]',
  ]) {
    assert.throws(
      () =>
        checkWorkspaceLifecycleWriters(contract, (path) => {
          const body = readFileSync(path, 'utf8');
          return path.endsWith('/storage/fs-layout.ts')
            ? `${body}\nconst unexpected = \`UPDATE ${table} SET lifecycle_state = 'deleted'\`;\n`
            : body;
        }),
      /Unmapped Workspace lifecycle SQL writer at apps\/nanocore\/src\/storage\/fs-layout\.ts/
    );
  }
});

test('[S5-M6-REP] the write map refuses mutation of immutable coverage by another owner', () => {
  assert.throws(
    () =>
      checkWorkspaceLifecycleWriters(contract, (path) => {
        const body = readFileSync(path, 'utf8');
        return path.endsWith('/storage/fs-layout.ts')
          ? `${body}\nconst unexpected = 'DELETE FROM "main"."worker_retirement_coverage"';`
          : body;
      }),
    /Unmapped immutable S5 coverage writer/
  );
});

test('[S5-6-COVER-JOIN] the write map requires its exact Native proof arm', () => {
  const edited = structuredClone(contract);
  const edge = edited.boundaries.U3.write_map.find(({ id }) => id === 'S5-6-COVER-JOIN');
  edge.write = "proofKind: 'unmapped-cover'";
  assert.throws(
    () => checkWorkspaceLifecycleWriters(edited),
    /S5 write-map edge S5-6-COVER-JOIN disagrees/
  );
});

const qualifiedUpdate = 'UPDATE "main"."workspace_registry" SET lifecycle_state = lifecycle_state';
for (const [form, literal] of [
  ['template', `\`${qualifiedUpdate}\``],
  ['single-quoted', `'${qualifiedUpdate}'`],
  ['double-quoted', JSON.stringify(qualifiedUpdate)],
  [
    'escaped SQL tokens and identifiers',
    String.raw`"\u0055PDATE \x22main\x22.\u0022workspace\x5fregistry\u0022 SET lifecycle\u005fstate = lifecycle_state"`,
  ],
  [
    'escaped template',
    '`UPDATE "main"."workspace\\u005fregistry" SET lifecycle_state = lifecycle_state`',
  ],
  [
    'template with a string substitution',
    `\`UPDATE "main"."workspace_\${"registry"}" SET lifecycle_state = lifecycle_state\``,
  ],
]) {
  test(`the Workspace write map checks decoded SQL in a ${form} string`, () => {
    assert.throws(
      () =>
        checkWorkspaceLifecycleWriters(contract, (path) =>
          path.endsWith('/storage/fs-layout.ts')
            ? `const unexpected = ${literal};\n`
            : readFileSync(path, 'utf8')
        ),
      /Unmapped Workspace lifecycle SQL writer at apps\/nanocore\/src\/storage\/fs-layout\.ts:1/
    );
  });
}

const sqlProbePath = '/storage/fs-layout.ts';
const sqlProbe = (body) => (path) =>
  path.endsWith(sqlProbePath) ? body : readFileSync(path, 'utf8');

for (const [form, body] of [
  [
    'concatenation',
    'sqlite.prepare(\'UPDATE "main".\' + \'"workspace_registry" SET lifecycle_state = lifecycle_state\').run();',
  ],
  ['parentheses', `sqlite.prepare((${JSON.stringify(qualifiedUpdate)})).run();`],
  [
    'constant template substitution',
    `sqlite.prepare(\`UPDATE "main"."workspace_\${("regis" + "try")}" SET lifecycle_state = lifecycle_state\`).run();`,
  ],
  [
    'const identifier',
    'const table = "workspace_registry";\nsqlite.prepare(\'UPDATE "main"."\' + table + \'" SET lifecycle_state = lifecycle_state\').run();',
  ],
]) {
  test(`the Workspace write map folds a SQL ${form}`, () => {
    assert.throws(
      () => checkWorkspaceLifecycleWriters(contract, sqlProbe(body)),
      /Unmapped Workspace lifecycle SQL writer at apps\/nanocore\/src\/storage\/fs-layout\.ts/
    );
  });
}

test('the Workspace write map refuses a runtime SQL argument at a database write site', () => {
  const body = [
    'declare const sqlite: import("better-sqlite3").Database;',
    'const name = "workspace_registry";',
    'function write(name: string) {',
    `  const statement = \`UPDATE "main"."\${name}" SET lifecycle_state = lifecycle_state\`;`,
    '  sqlite.prepare(statement).run();',
    '}',
  ].join('\n');
  assert.throws(
    () => checkWorkspaceLifecycleWriters(contract, sqlProbe(body)),
    /Unmapped nonconstant SQL at \d+ database sites:[\s\S]*apps\/nanocore\/src\/storage\/fs-layout\.ts:5/
  );
});

for (const [spelling, call] of [
  ['optional chain', 'sqlite?.prepare(input);'],
  ['explicit null check', 'if (sqlite !== undefined) sqlite.prepare(input);'],
]) {
  test(`the Workspace SQL census refuses a nullable prepare with an ${spelling}`, () => {
    const body = [
      'function injected(sqlite: import("better-sqlite3").Database | undefined, input: string) {',
      `  ${call}`,
      '}',
    ].join('\n');
    assert.throws(
      () => checkWorkspaceLifecycleWriters(contract, sqlProbe(body)),
      /fs-layout\.ts:2 \(opaque\).*#injected sha256:/
    );
  });
}

for (const [label, statement] of [
  [
    'a protected column in a concatenated fragment',
    `sqlite.exec('UPDATE other_table SET ' + ('life' + 'cycle_state') + ' = ' + input);`,
  ],
  ['a nonconstant table position', `sqlite.exec(\`DELETE FROM "main"."\${input}" WHERE id = 1\`);`],
  ['opaque SQL outside the baseline', 'sqlite.exec(input);'],
  ['a parameter with a statement terminator', 'sqlite.exec(input + ";");'],
  ['a literal prefix with a parameter body', 'sqlite.exec("/* prefix */ " + input);'],
]) {
  test(`the Workspace SQL census refuses ${label}`, () => {
    const body = [
      'declare const sqlite: import("better-sqlite3").Database;',
      'function injected(input: string) {',
      `  ${statement}`,
      '}',
    ].join('\n');
    assert.throws(
      () => checkWorkspaceLifecycleWriters(contract, sqlProbe(body)),
      /fs-layout\.ts:3 \(opaque\).*#injected sha256:/
    );
  });
}

test('the collection writer mapping requires the admitted App database', () => {
  const body = [
    "import type { CoreDb } from '../storage/db.js';",
    "import { collectionTableName, quoteIdent } from './native.js';",
    'function insertRecordRow(appDb: CoreDb, collection: { id: string }, quoted: string, placeholders: string) {',
    `  appDb.sqlite.prepare(\`INSERT INTO \${quoteIdent(collectionTableName(collection.id))} (\${quoted}) VALUES (\${placeholders})\`).run();`,
    '}',
  ].join('\n');
  assert.throws(
    () =>
      checkWorkspaceLifecycleWriters(contract, (path) =>
        path.endsWith('/generative-kernel/native-command-worker.ts')
          ? body
          : readFileSync(path, 'utf8')
      ),
    /native-command-worker\.ts:4 \(opaque\)/
  );
});

test('the write map rejects a new raw statement-batch caller with constant SQL', () => {
  const body = [
    "import { getControlStoreWorkerClient } from './control-store-worker-client.js';",
    "getControlStoreWorkerClient().write('core:fixture', [",
    "  { mode: 'get', sql: 'SELECT 1', parameters: [] },",
    ']);',
  ].join('\n');
  assert.throws(
    () => checkWorkspaceLifecycleWriters(contract, sqlProbe(body)),
    /Unmapped raw statement-batch caller:[\s\S]*apps\/nanocore\/src\/storage\/fs-layout\.ts:2/
  );
});

test('the write map rejects a change to a listed SQL producer', () => {
  assert.throws(
    () =>
      checkWorkspaceLifecycleWriters(contract, (path) => {
        const body = readFileSync(path, 'utf8');
        return path.endsWith('/src/audit-events.ts')
          ? body.replace(
              '  assertNoUnsafeAuditValue(input);',
              '  // drift\n  assertNoUnsafeAuditValue(input);'
            )
          : body;
      }),
    /Workspace SQL proof changed: apps\/nanocore\/src\/audit-events\.ts#prepareAuditEventStatement/
  );
});

const brokenTables = [
  ['missing trigger', (c) => delete c.transitions[0].trigger, /trigger/],
  [
    'blank guard',
    (c) => {
      c.transitions[0].guard = ' ';
    },
    /guard/,
  ],
  ['missing effects', (c) => delete c.transitions[0].effects, /effects/],
  ['missing writer', (c) => delete c.transitions[0].writer, /writer/],
  [
    'two writers',
    (c) => {
      c.transitions[0].writer = c.owners.slice(0, 2);
    },
    /writer/,
  ],
  [
    'second writer field',
    (c) => {
      c.transitions[0].writers = c.owners;
    },
    /writers/,
  ],
  [
    'wrong deciding owner',
    (c) => {
      c.transitions[0].writer = 'Core Compute Manager';
    },
    /W1.*owner/,
  ],
  [
    'unknown source state',
    (c) => {
      c.transitions[0].from = 'Missing';
    },
    /W1.*source/,
  ],
  [
    'unknown target state',
    (c) => {
      c.transitions[0].to = 'Missing';
    },
    /W1.*target/,
  ],
  [
    'terminal source',
    (c) => {
      c.transitions[0].from = 'Deleted';
    },
    /W1.*terminal/,
  ],
  [
    'non-terminal state without exit',
    (c) => {
      c.objects[0].states.push('Waiting');
    },
    /Workspace.Waiting.*exit/,
  ],
  ['missing deadline', (c) => delete c.transitions[0].exit.deadline, /deadline/],
  [
    'blank disposition',
    (c) => {
      c.transitions[0].exit.disposition = '\t';
    },
    /disposition/,
  ],
  [
    'unknown premise',
    (c) => {
      c.transitions[0].premises.push('PM10');
    },
    /W1.*PM10/,
  ],
  [
    'unknown protocol',
    (c) => {
      c.transitions[0].protocol = 'P5';
    },
    /W1.*P5/,
  ],
  [
    'duplicate transition ID',
    (c) => {
      c.transitions.push(c.transitions[0]);
    },
    /duplicate.*W1/,
  ],
  [
    'missing object edge reference',
    (c) => {
      c.objects[0].transitions.pop();
    },
    /W9.*index/,
  ],
  [
    'incorrect count',
    (c) => {
      c.counts.transitions++;
    },
    /counts.transitions/,
  ],
  [
    'missing retained guarantee',
    (c) => {
      c.retained_guarantees.pop();
    },
    /D5/,
  ],
  [
    'missing physical proof fields',
    (c) => {
      c.proofs.whole_retirement.fields = [];
    },
    /fields/,
  ],
  [
    'unknown boundary proof',
    (c) => {
      c.boundaries.U2.proofs.push('absent');
    },
    /U2.*absent/,
  ],
  [
    'invalid participant admission state',
    (c) => {
      c.participant_contract.admission.initial_state = 'Gone';
    },
    /participant.*Gone/,
  ],
];
for (const [name, mutate, diagnostic] of brokenTables) {
  test(name, () => {
    const candidate = structuredClone(contract);
    mutate(candidate);
    assert.throws(() => validateLifecycleContract(candidate), diagnostic);
  });
}

test('the checker returns a failing exit status for invalid JSON and an invalid table', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lifecycle-contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'candidate.json');
  const script = fileURLToPath(new URL('../scripts/check-lifecycle-contract.mjs', import.meta.url));
  for (const [bytes, error] of [
    ['{', /JSON/],
    ['{}', /kind/],
  ]) {
    writeFileSync(path, bytes);
    const result = spawnSync(process.execPath, [script, path], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
  }
});
