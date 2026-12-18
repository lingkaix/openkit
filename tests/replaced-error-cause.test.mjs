import assert from 'node:assert/strict';
import test from 'node:test';
import { compareAllowances, missingCauses } from '../scripts/check-replaced-error-cause.mjs';

const scan = (body) => missingCauses('probe.ts', body);
const count = (body) => scan(`async function f() { try {} catch (err) { ${body} } }`).length;

test('the direct catch binding and an exact constructor cause pass', () => {
  assert.deepEqual(
    scan(`
      try {} catch (err) {
        if (known(err)) throw err;
        throw new OperationError('forbidden', 'Denied', 403, { cause: err });
      }
      try {} catch (cause) {
        throw new AggregateError([], 'Denied', { cause });
        throw (((cause)));
      }
      try {} catch (err) {
        throw (err as Error);
      }
    `),
    []
  );
});

test('every rejected review counterexample is reported', () => {
  for (const body of [
    "let next; next = new Error('x'); throw next;",
    "const cause = err; throw new Error('x', { cause });",
    "(() => { throw new Error('replacement'); })();",
    "(flag ? () => { throw new Error('replacement'); } : () => {})();",
    "(() => { throw new Error('replacement'); }).call(null);",
    "const fn = () => { throw new Error('replacement'); }; fn();",
    'throw next; const next = err;',
    'const next = other; throw next = err;',
  ])
    assert.equal(count(body), 1, body);
});

test('throw expression classes outside the two exact forms are reported', () => {
  for (const body of [
    'const next = err; throw next;',
    'throw flag ? err : new Error("x");',
    'throw next = err;',
    'throw factory(err);',
    'throw await Promise.resolve(err);',
    "throw Object.assign(new Error('x'), { cause: err });",
    "let next = err; if (flag) next = new Error('x'); throw next;",
    'let next; if (flag) next = err; throw next;',
    'let next = err; [next = err] = values; throw next;',
    'let next = err; function mutate() { next = other; } mutate(); throw next;',
    'throw "replacement";',
    'function later() { throw new Error("x"); }',
  ])
    assert.equal(count(body), 1, body);
});

test('nested function bodies do not exempt a replacement or a carried throw', () => {
  assert.equal(count('function nested() { throw new Error("x"); }'), 1);
  assert.deepEqual(
    scan(`
      try {} catch (err) {
        function nested() { throw err; }
        const arrow = () => { throw new Error('x', { cause: err }); };
      }
    `),
    []
  );
});

test('any write to the catch binding in the catch body disables both passing forms', () => {
  for (const body of [
    'err = other; throw err;',
    'throw err; err = other;',
    '[err] = values; throw err;',
    'err += 1; throw err;',
    'err++; throw err;',
    'for (err of values) {} throw err;',
    'function mutate() { err = other; } throw err;',
    'err = other; throw new Error("x", { cause: err });',
    'var err = other; throw err;',
    'for (var err of values) {} throw err;',
    'for (var err in values) {} throw err;',
    'if (flag) { var { err } = values; } throw new Error("x", { cause: err });',
  ])
    assert.equal(count(body), 1, body);
  for (const body of [
    'function local() { var err = other; } throw err;',
    '{ let err = other; } throw err;',
  ])
    assert.equal(count(body), 0, body);
});

test('shadowed names do not satisfy either form', () => {
  const sites = scan(`
    try {} catch (err) {
      { const err = other; throw err; }
      try {} catch (inner) { throw new Error('x', { cause: err }); }
      { const cause = err; throw new Error('x', { cause }); }
    }
    try {} catch (cause) {
      { const cause = other; throw new Error('x', { cause }); }
    }
  `);
  assert.equal(sites.length, 4);
});

test('an unbound catch cannot satisfy either form', () => {
  const sites = scan(`
    try {} catch { throw new OperationError('forbidden', 'Denied', 403); }
    try {} catch { throw new AggregateError([], 'Denied'); }
  `);
  assert.deepEqual(
    sites.map((site) => site.constructorName),
    ['OperationError', 'AggregateError']
  );
});

test('the last literal cause key decides and later spread or computed syntax cannot pass', () => {
  assert.deepEqual(
    scan(`
      try {} catch (err) {
        throw new Error('x', { cause: other, cause: err });
        throw new Error('x', { ...options, cause: err });
      }
    `),
    []
  );
  assert.equal(count('throw new Error("x", { cause: err, ...options });'), 1);
  assert.equal(count('throw new Error("x", { cause: err, [key]: value });'), 1);
  assert.equal(count('throw new Error("x", { cause: other });'), 1);
  assert.equal(count('throw new Error("x", { cause: err.message });'), 1);
  assert.equal(count('throw new Error({ cause: err }, "x");'), 1);
});

test('allowances follow the guarded construction, count copies and reject stale entries', () => {
  const original = 'function a() { try {} catch { if (denied) throw new Error("old"); } }';
  const sites = scan(original);
  const allowed = [[sites[0].key, 'Existing refusal pending owner migration']];
  assert.deepEqual(compareAllowances(scan(`\n${original}`), allowed), []);
  assert.equal(compareAllowances([...sites, ...sites], allowed).length, 1);
  assert.equal(compareAllowances([], allowed).length, 1);
  assert.deepEqual(compareAllowances(scan(original.replace('a()', 'b()')), allowed), []);
  assert.equal(compareAllowances(missingCauses('other.ts', original), allowed).length, 2);
  assert.equal(compareAllowances(scan(original.replace('denied', 'missing')), allowed).length, 2);
  assert.equal(compareAllowances(scan(original.replace('old', 'new')), allowed).length, 2);
  assert.throws(() => compareAllowances(sites, [[sites[0].key, ' ']]), /reason/);
});
