// C6/C7, ENG-HOST-OFF-LOOP-1212. The real carrier requires a qualified
// tmpfs mount. Check the production borrow at its I/O boundary without
// creating a carrier or starting an Epoch. Use the app's pinned rustc.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('r5_carrier_file_operations_do_not_borrow_through_a_mutex_guard', () => {
  const dir = mkdtempSync(join(tmpdir(), 'carrier-mir-'));
  try {
    const output = join(dir, 'host.mir');
    execFileSync(
      'cargo',
      ['rustc', '--locked', '--bin', 'nanohost', '--', `--emit=mir=${output}`],
      {
        cwd: new URL('../', import.meta.url),
        stdio: 'inherit',
      }
    );
    // MIR locals are scoped to one function. A direct receiver borrowed
    // from MutexGuard cannot outlive the guard. Count only actual calls,
    // not the existence of a lock or a method in the same function.
    const observed = new Set();
    const guarded = [];
    for (const body of readFileSync(output, 'utf8').split(/^fn /m)) {
      if (!body.includes('CredentialCarrier')) continue;
      const borrows = new Set();
      for (const line of body.split('\n')) {
        const borrow = line.match(
          /^\s*(_\d+) = <.*MutexGuard<.*CredentialCarrier> as .*Deref(?:Mut)?>::deref(?:_mut)?\(/
        );
        if (borrow) borrows.add(borrow[1]);
        const call = line.match(
          / = (?:\w+::)*CredentialCarrier::(import|replace|withdraw_sources|remove_after_absence)\((?:copy|move) (_\d+)[,)]/
        );
        if (!call) continue;
        observed.add(call[1]);
        if (borrows.has(call[2])) guarded.push(call[1]);
      }
    }
    assert.deepEqual(
      [...observed].sort(),
      ['import', 'remove_after_absence', 'replace', 'withdraw_sources'],
      'incomplete coverage of carrier I/O calls in production MIR'
    );
    assert.deepEqual(
      guarded.sort(),
      [],
      'carrier file operation called through a live mutex guard'
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
