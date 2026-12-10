#!/usr/bin/env node
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript6';
import { assignOwners } from './check-module-deps.mjs';
import { enclosingOperation } from './validate-storage-access.mjs';

const scriptRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const BASELINE_KIND = 'openkit-object-model-baseline/v1';
const printer = ts.createPrinter({ removeComments: true });
const cli = parseCli(process.argv.slice(2));
const repoRoot = cli.root;
const modelPath = cli.modelPath ?? path.join(repoRoot, 'docs/core/object-model.json');
const baselinePath = path.join(repoRoot, 'scripts/object-model-baseline.json');

/** A positional model path validates only; the repository mode also runs the member and refusal ratchet. */
function parseCli(argv) {
  const parsed = { root: scriptRoot, modelPath: null, ratchet: true, write: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root' && argv[index + 1]) {
      index += 1;
      parsed.root = path.resolve(argv[index]);
    } else if (arg === '--write-baseline') parsed.write = true;
    else if (!arg.startsWith('--') && parsed.modelPath === null) {
      parsed.modelPath = path.resolve(arg);
      parsed.ratchet = false;
    } else {
      console.error('Usage: check-object-model.mjs [model.json | --root DIR [--write-baseline]]');
      process.exit(2);
    }
  }
  return parsed;
}
const errors = [];

function fail(message) {
  errors.push(message);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateString(value, label) {
  if (typeof value !== 'string' || value.length === 0) fail(`${label} must be a non-empty string`);
}

function validateCitation(value, label) {
  if (!isObject(value)) {
    fail(`${label} must be an object`);
    return;
  }
  if (
    typeof value.path !== 'string' ||
    value.path.length === 0 ||
    !Number.isInteger(value.lineStart) ||
    !Number.isInteger(value.lineEnd)
  ) {
    fail(`${label} must include path, lineStart, and lineEnd`);
    return;
  }
  const { path: citedPath, lineStart, lineEnd } = value;
  if (lineStart < 1 || lineEnd < lineStart) {
    fail(`${label}: invalid line range ${lineStart}-${lineEnd} in ${citedPath}`);
    return;
  }
  if (path.isAbsolute(citedPath)) {
    fail(`${label}: citation path must be repository-relative: ${citedPath}`);
    return;
  }
  const absolute = path.resolve(repoRoot, citedPath);
  if (!absolute.startsWith(repoRoot + path.sep)) {
    fail(`${label}: citation path escapes the repository: ${citedPath}`);
    return;
  }
  if (!fs.existsSync(absolute)) {
    fail(`${label}: cited path does not exist: ${citedPath}`);
    return;
  }
  const lineCount = fs.readFileSync(absolute, 'utf8').split('\n').length;
  if (lineEnd > lineCount) {
    fail(`${label}: line range ${lineStart}-${lineEnd} exceeds ${citedPath} length ${lineCount}`);
  }
}

function validateWriter(value, label) {
  if (!isObject(value)) {
    fail(`${label} must be an object`);
    return;
  }
  validateString(value.module, `${label}.module`);
  validateString(value.operation, `${label}.operation`);
  validateCitation(value.citation, `${label}.citation`);
}

function validateModel(model) {
  if (!isObject(model)) {
    fail('model must be an object');
    return;
  }
  if (model.schemaVersion !== 1) fail('schemaVersion must be 1');
  if (model.kind !== 'openkit-current-object-model/v1')
    fail('kind must be openkit-current-object-model/v1');
  if (!isObject(model.modules)) fail('modules must be an object');
  if (!Array.isArray(model.objects) || model.objects.length === 0) {
    fail('objects must be a non-empty array');
    return;
  }
  const names = new Set();
  model.objects.forEach((object, index) => {
    const label = `objects[${index}]`;
    if (!isObject(object)) {
      fail(`${label} must be an object`);
      return;
    }
    validateString(object.name, `${label}.name`);
    if (names.has(object.name)) fail(`${label}.name is duplicated: ${object.name}`);
    names.add(object.name);
    validateString(object.concept, `${label}.concept`);
    if (!isObject(object.store) || typeof object.store.kind !== 'string')
      fail(`${label}.store.kind is required`);
    validateCitation(object.store?.evidence, `${label}.store.evidence`);
    if (!isObject(object.identity)) fail(`${label}.identity must be an object`);
    else {
      validateString(object.identity.key, `${label}.identity.key`);
      validateCitation(object.identity.evidence, `${label}.identity.evidence`);
      if (!Array.isArray(object.identity.mintedBy) || object.identity.mintedBy.length === 0)
        fail(`${label}.identity.mintedBy must be a non-empty array`);
      else
        object.identity.mintedBy.forEach((writer, writerIndex) => {
          validateWriter(writer, `${label}.identity.mintedBy[${writerIndex}]`);
        });
    }
    if (!Array.isArray(object.facts) || object.facts.length === 0)
      fail(`${label}.facts must be a non-empty array`);
    else
      object.facts.forEach((fact, factIndex) => {
        const factLabel = `${label}.facts[${factIndex}]`;
        validateString(fact.id, `${factLabel}.id`);
        if (!Array.isArray(fact.fields)) fail(`${factLabel}.fields must be an array`);
        if (!Array.isArray(fact.writers) || fact.writers.length === 0)
          fail(`${factLabel}.writers must be a non-empty array`);
        else
          fact.writers.forEach((writer, writerIndex) => {
            validateWriter(writer, `${factLabel}.writers[${writerIndex}]`);
          });
        if (!Array.isArray(fact.citations) || fact.citations.length === 0)
          fail(`${factLabel}.citations must be a non-empty array`);
        else
          fact.citations.forEach((citation, citationIndex) => {
            validateCitation(citation, `${factLabel}.citations[${citationIndex}]`);
          });
      });
    if (!isObject(object.stateMachine)) fail(`${label}.stateMachine must be an object`);
    else {
      if (!Array.isArray(object.stateMachine.states) || object.stateMachine.states.length === 0)
        fail(`${label}.stateMachine.states must be a non-empty array`);
      validateCitation(object.stateMachine.evidence, `${label}.stateMachine.evidence`);
      if (!Array.isArray(object.stateMachine.transitions))
        fail(`${label}.stateMachine.transitions must be an array`);
      else
        object.stateMachine.transitions.forEach((transition, transitionIndex) => {
          validateString(transition.to, `${label}.stateMachine.transitions[${transitionIndex}].to`);
          if (transition.from !== null && typeof transition.from !== 'string')
            fail(
              `${label}.stateMachine.transitions[${transitionIndex}].from must be null or a string`
            );
          validateCitation(
            transition.evidence,
            `${label}.stateMachine.transitions[${transitionIndex}].evidence`
          );
        });
    }
    if (!Array.isArray(object.holds)) fail(`${label}.holds must be an array`);
    else
      object.holds.forEach((hold, holdIndex) => {
        const holdLabel = `${label}.holds[${holdIndex}]`;
        validateString(hold.id, `${holdLabel}.id`);
        validateString(hold.state, `${holdLabel}.state`);
        validateCitation(hold.evidence, `${holdLabel}.evidence`);
        if (hold.exit !== null) {
          if (!isObject(hold.exit)) fail(`${holdLabel}.exit must be null or an object`);
          else {
            validateString(hold.exit.kind, `${holdLabel}.exit.kind`);
            validateString(hold.exit.summary, `${holdLabel}.exit.summary`);
            validateCitation(hold.exit.evidence, `${holdLabel}.exit.evidence`);
          }
        }
      });
    if (!Array.isArray(object.links)) fail(`${label}.links must be an array`);
    else
      object.links.forEach((link, linkIndex) => {
        const linkLabel = `${label}.links[${linkIndex}]`;
        validateString(link.to, `${linkLabel}.to`);
        if (!Array.isArray(link.fields)) fail(`${linkLabel}.fields must be an array`);
        validateCitation(link.evidence, `${linkLabel}.evidence`);
      });
  });
}

let model;
try {
  model = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
} catch (error) {
  console.error(
    `object-model validation failed: cannot read or parse ${modelPath}: ${error.message}`
  );
  process.exit(1);
}
validateModel(model);

if (errors.length > 0) {
  for (const error of errors) console.error(`object-model validation failed: ${error}`);
  process.exit(1);
}

if (cli.ratchet) {
  const failures = ratchet(identityKeys(model), refusalSites(repoRoot));
  if (failures.length > 0) {
    for (const failure of failures) console.error(`object-model ratchet: ${failure}`);
    process.exit(1);
  }
}

/** Writers of a multiple-writer fact and holds without an exit, keyed by name. */
function identityKeys(value) {
  const facts = {};
  const holds = {};
  for (const object of value.objects) {
    for (const fact of object.facts) {
      if (fact.writers.length < 2) continue;
      facts[`${object.name}|${fact.id}`] = [
        ...new Set(fact.writers.map((writer) => `${writer.operation} @ ${writer.citation.path}`)),
      ].sort();
    }
    for (const hold of object.holds) if (hold.exit === null) holds[`${object.name}|${hold.id}`] = 1;
  }
  return { facts, holds };
}

/** Production typed-refusal construction sites (`new <Name>Refusal(...)`), keyed by file, operation, class and call. */
function refusalSites(root) {
  const assigned = assignOwners(root);
  if (!assigned.ok) {
    console.error(`object-model ratchet: cannot read owner map: ${assigned.errors[0]}`);
    process.exit(1);
  }
  const counts = {};
  for (const file of [...assigned.owners.keys()].sort()) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    const source = ts.createSourceFile(
      file,
      fs.readFileSync(path.join(root, file), 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    const visit = (node) => {
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^[A-Z]\w*Refusal$/.test(node.expression.text)
      ) {
        const call = printer.printNode(ts.EmitHint.Expression, node, source).trim();
        const hash = createHash('sha256').update(call).digest('hex').slice(0, 16);
        const key = `${file}|${enclosingOperation(node)}|${node.expression.text}|${hash}`;
        counts[key] = (counts[key] ?? 0) + 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return counts;
}

/**
 * Members and holds only shrink. Each refusal site is a floor: a removed or changed construction
 * site fails until its owner's replacement passes and an independently reviewed change removes it.
 */
function ratchet(actual, refusals) {
  const failures = [];
  let baseline = null;
  if (fs.existsSync(baselinePath)) {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    if (baseline?.kind !== BASELINE_KIND) return [`${baselinePath} is not ${BASELINE_KIND}`];
  } else if (!cli.write) return [`missing ${path.relative(repoRoot, baselinePath)}`];
  const allowed = baseline ?? { facts: actual.facts, holds: actual.holds, refusals };
  const stale = [];
  for (const [key, writers] of Object.entries(actual.facts)) {
    const known = allowed.facts[key];
    if (!known) failures.push(`new multiple-writer fact ${key}: ${writers.join(', ')}`);
    else
      for (const writer of writers)
        if (!known.includes(writer)) failures.push(`new writer of ${key}: ${writer}`);
  }
  for (const [key, writers] of Object.entries(allowed.facts)) {
    for (const writer of writers)
      if (!actual.facts[key]?.includes(writer)) stale.push(`writer of ${key}: ${writer}`);
  }
  for (const key of Object.keys(actual.holds))
    if (!allowed.holds[key]) failures.push(`new hold without exit ${key}`);
  for (const key of Object.keys(allowed.holds))
    if (!actual.holds[key]) stale.push(`hold without exit ${key}`);
  for (const [key, floor] of Object.entries(allowed.refusals)) {
    if ((refusals[key] ?? 0) < floor) {
      failures.push(
        `refusal site ${key} fell ${refusals[key] ?? 0} < ${floor}; remove it from the baseline only with the replacement's passing witness and an independent review`
      );
    }
  }
  if (cli.write) {
    if (failures.length > 0) return failures;
    const raised = { ...allowed.refusals };
    for (const [key, count] of Object.entries(refusals))
      raised[key] = Math.max(raised[key] ?? 0, count);
    const next = {
      kind: BASELINE_KIND,
      facts: actual.facts,
      holds: actual.holds,
      refusals: raised,
    };
    fs.writeFileSync(baselinePath, `${JSON.stringify(next, null, 2)}\n`);
    return [];
  }
  for (const item of stale)
    failures.push(`stale allowance ${item}; run with --write-baseline to shrink`);
  return failures;
}

const counts = {
  factsWithMultipleWriters: model.objects.reduce(
    (total, object) => total + object.facts.filter((fact) => fact.writers.length > 1).length,
    0
  ),
  holdsWithoutExit: model.objects.reduce(
    (total, object) => total + object.holds.filter((hold) => hold.exit === null).length,
    0
  ),
};
console.log(JSON.stringify(counts, null, 2));
