import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { closeWorkspaceProductReadHandles } from '../control-store-product-records.js';
import { openCoreDb, workspaceDbPath } from '../db.js';
import { userDbPath } from '../fs-layout.js';
import { prepareVaultHomes } from '../vault-home-boot.js';
import { vaultRows } from '../vault-homes.js';
import { listVaultGrants, listVaultReferences } from '../vault-native-codecs.js';

// Linux-only child. The parent owns the root, the completed publications and the soft limit.
const [root, limit, userId, ...ids] = process.argv.slice(2);
assert(root && limit && userId);
const core = openCoreDb(root);
const files = [...ids.map((id) => workspaceDbPath(root, id)), userDbPath(root, userId)];
function handles() {
  const paths = [];
  for (const fd of readdirSync('/proc/self/fd')) {
    try {
      const path = readlinkSync(`/proc/self/fd/${fd}`);
      if (path.startsWith(`${root}/workspaces/`) || path.startsWith(`${root}/users/`))
        paths.push(path);
    } catch (error) {
      // readdir itself briefly owned a descriptor.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return paths.sort();
}

const warnings: unknown[][] = [];
console.warn = (...args: unknown[]) => warnings.push(args);
// Node raises the soft limit during startup. Pick a limit centered in the mod-5 bucket
// for the requested poolSize so a 1-fd fluctuation in /proc/self/fd cannot shift Math.floor((limit - used - 384) / 5).
const targetPoolSize = Number(limit);
const usedBeforeLimit = (await readdir('/proc/self/fd')).length;
const effectiveLimit = 384 + usedBeforeLimit + targetPoolSize * 5 + 2;
execFileSync('prlimit', ['--pid', String(process.pid), `--nofile=${effectiveLimit}:`], {
  timeout: 5000,
});
const pool = await prepareVaultHomes(core, {
  closed: () => false,
  unavailable: () => new Error('Unexpected incomplete inventory'),
});
try {
  // SUP-CENSUS-DESIGN-1212 reserves 384 descriptors and budgets five per home.
  const poolSize = targetPoolSize;
  assert(poolSize > 0 && poolSize < ids.length);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.length, 1);
  assert.deepEqual(JSON.parse(String(warnings[0]?.[0])), {
    event: 'openkit.vault.reader_overflow',
    homes: files.length,
    poolSize,
  });
  assert(pool.reason && pool.reason.includes(`homes=${files.length}`));
  assert(pool.reason.includes(`poolSize=${poolSize}`));
  assert(!pool.reason.includes(root) && ![...ids, userId].some((id) => pool.reason!.includes(id)));
  const warm = handles();
  assert.equal(files.filter((path) => warm.includes(path)).length, poolSize);
  const inventory = {
    references: listVaultReferences(core),
    grants: listVaultGrants(core),
  };
  assert.deepEqual(handles(), warm);
  const overflow = ids.find((_, index) => !warm.includes(files[index]!));
  assert(overflow);
  // Inject a statement error inside an overflow probe, after opening its real database.
  assert.throws(
    () =>
      vaultRows(core, 'SELECT missing_column FROM vault_grants', [], {
        ownerScope: 'workspace',
        workspaceId: overflow,
      }),
    /no such column/
  );
  assert.deepEqual(handles(), warm);
  const first = files.find((path) => warm.includes(path));
  assert(first);
  closeWorkspaceProductReadHandles(first);
  assert.deepEqual(
    handles(),
    warm.filter((path) => !path.startsWith(first))
  );
  closeWorkspaceProductReadHandles(root);
  assert.deepEqual(handles(), []);
  assert.deepEqual(listVaultGrants(core), inventory.grants);
  assert(handles().length > 0);
  assert.equal(warnings.length, 1);
  process.stdout.write(JSON.stringify(inventory));
} finally {
  pool.close();
  core.sqlite.close();
}
assert.deepEqual(handles(), []);
