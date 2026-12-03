#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const modelPath = path.resolve(
  process.argv[2] ?? path.join(repoRoot, 'docs/core/object-model.json')
);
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

function validateCitation(value, label, seen = new WeakSet()) {
  if (!isObject(value)) {
    fail(`${label} must be an object`);
    return;
  }
  if (seen.has(value)) return;
  seen.add(value);
  if (
    typeof value.path === 'string' &&
    Number.isInteger(value.lineStart) &&
    Number.isInteger(value.lineEnd)
  ) {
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
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    if (isObject(nested)) validateCitation(nested, `${label}.${key}`, seen);
    else if (Array.isArray(nested)) {
      nested.forEach((item, index) => {
        if (isObject(item)) validateCitation(item, `${label}.${key}[${index}]`, seen);
      });
    }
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
