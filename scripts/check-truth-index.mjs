#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const inputArgument = process.argv[2] ?? 'docs/core/convergence-inventory.json';
const inputPath = isAbsolute(inputArgument) ? inputArgument : resolve(repoRoot, inputArgument);

function fail(message) {
  console.error(`truth-index error: ${message}`);
  process.exit(1);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function lineCount(path) {
  return readFileSync(path, 'utf8').split(/\r?\n/u).length;
}

function validateCitation(citation, label, errors) {
  if (!isObject(citation)) {
    errors.push(`${label} is not an object`);
    return;
  }
  const { path, lineStart, lineEnd } = citation;
  if (typeof path !== 'string' || path.length === 0 || isAbsolute(path) || path.includes('..')) {
    errors.push(`${label} has an unsafe or empty path`);
    return;
  }
  if (!Number.isInteger(lineStart) || lineStart < 1) {
    errors.push(`${label} has invalid lineStart`);
    return;
  }
  if (!Number.isInteger(lineEnd) || lineEnd < lineStart) {
    errors.push(`${label} has invalid lineEnd`);
    return;
  }
  if (path.startsWith('legacy:docs/')) {
    return;
  }
  const absolute = resolve(repoRoot, path);
  if (!existsSync(absolute)) {
    errors.push(`${label} cites missing path ${path}`);
    return;
  }
  const count = lineCount(absolute);
  if (lineEnd > count) {
    errors.push(`${label} cites ${path}:${lineStart}-${lineEnd} outside ${count} lines`);
  }
}

function collectCitations(value, label, citations) {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      collectCitations(item, `${label}[${index}]`, citations);
    }
    return;
  }
  if (!isObject(value)) return;
  if (typeof value.path === 'string' && Number.isInteger(value.lineStart)) {
    citations.push({ value, label });
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    collectCitations(item, `${label}.${key}`, citations);
  }
}

function validateConcept(concept, index, errors) {
  const label = `concepts[${index}]`;
  if (!isObject(concept)) {
    errors.push(`${label} is not an object`);
    return;
  }
  for (const field of ['id', 'name', 'kind', 'atomicObject']) {
    if (typeof concept[field] !== 'string' || concept[field].length === 0) {
      errors.push(`${label}.${field} is missing or not a non-empty string`);
    }
  }
  if (!/^M[1-9]$/u.test(concept.ownerModule ?? '')) {
    errors.push(`${label}.ownerModule is not M1 through M9`);
  }
  if (!Array.isArray(concept.schemaTypes)) {
    errors.push(`${label}.schemaTypes is not an array`);
  } else {
    concept.schemaTypes.forEach((schema, schemaIndex) => {
      if (
        !isObject(schema) ||
        typeof schema.kind !== 'string' ||
        typeof schema.symbol !== 'string'
      ) {
        errors.push(`${label}.schemaTypes[${schemaIndex}] lacks kind or symbol`);
      }
    });
  }
  if (!Array.isArray(concept.tests)) {
    errors.push(`${label}.tests is not an array`);
  } else {
    concept.tests.forEach((testEntry, testIndex) => {
      const testLabel = `${label}.tests[${testIndex}]`;
      if (
        !isObject(testEntry) ||
        typeof testEntry.name !== 'string' ||
        testEntry.name.length === 0
      ) {
        errors.push(`${testLabel} lacks a test name`);
      }
      if (isObject(testEntry)) validateCitation(testEntry, testLabel, errors);
    });
  }
  if (Object.hasOwn(concept, 'additionalSpecs') && !Array.isArray(concept.additionalSpecs)) {
    errors.push(`${label}.additionalSpecs is not an array`);
  } else if (Array.isArray(concept.additionalSpecs)) {
    concept.additionalSpecs.forEach((spec, specIndex) => {
      const specLabel = `${label}.additionalSpecs[${specIndex}]`;
      if (!isObject(spec) || typeof spec.heading !== 'string' || spec.heading.length === 0) {
        errors.push(`${specLabel} lacks a nonempty heading`);
        return;
      }
      validateCitation(spec, specLabel, errors);
    });
  }
}

function readJson() {
  try {
    return JSON.parse(readFileSync(inputPath, 'utf8'));
  } catch (error) {
    fail(`cannot read ${inputPath}: ${error.message}`);
  }
}

const data = readJson();
const errors = [];
if (!isObject(data)) {
  errors.push('root is not an object');
} else {
  if (data.schemaVersion !== 1) errors.push('schemaVersion is not 1');
  if (data.index !== 'truth-source-index/v1') errors.push('index is not truth-source-index/v1');
  for (const field of ['concepts', 'duplicates', 'stale', 'orphans']) {
    if (!Array.isArray(data[field])) errors.push(`${field} is not an array`);
  }
}

if (errors.length > 0) fail(`schema error: ${errors.join('; ')}`);

const conceptIds = new Set();
data.concepts.forEach((concept, index) => {
  validateConcept(concept, index, errors);
  if (typeof concept.id === 'string') {
    if (conceptIds.has(concept.id)) errors.push(`duplicate concept id ${concept.id}`);
    conceptIds.add(concept.id);
  }
});

for (const [field, entries] of [
  ['duplicates', data.duplicates],
  ['stale', data.stale],
  ['orphans', data.orphans],
]) {
  entries.forEach((entry, index) => {
    if (!isObject(entry) || typeof entry.id !== 'string' || typeof entry.summary !== 'string') {
      errors.push(`${field}[${index}] lacks id or summary`);
      return;
    }
    const references = field === 'duplicates' ? entry.conceptIds : [entry.conceptId];
    if (!Array.isArray(references) || references.some((id) => !conceptIds.has(id))) {
      errors.push(`${field}[${index}] references an unknown concept`);
    }
  });
}

const citations = [];
collectCitations(data.concepts, 'concepts', citations);
collectCitations(data.duplicates, 'duplicates', citations);
collectCitations(data.stale, 'stale', citations);
for (const { value, label } of citations) validateCitation(value, label, errors);

if (errors.length > 0) fail(`schema error: ${errors.join('; ')}`);

for (const [conceptIndex, concept] of data.concepts.entries()) {
  for (const [schemaIndex, schema] of concept.schemaTypes.entries()) {
    if (typeof schema.path !== 'string' || !existsSync(resolve(repoRoot, schema.path))) continue;
    const text = readFileSync(resolve(repoRoot, schema.path), 'utf8').split(/\r?\n/u);
    const cited = text.slice(schema.lineStart - 1, schema.lineEnd).join('\n');
    if (!cited.includes(schema.symbol)) {
      errors.push(
        `concepts[${conceptIndex}].schemaTypes[${schemaIndex}] symbol ${schema.symbol} is absent from its cited lines`
      );
    }
  }
  for (const [testIndex, testEntry] of concept.tests.entries()) {
    const testLabel = `concepts[${conceptIndex}].tests[${testIndex}]`;
    if (typeof testEntry.path !== 'string' || !existsSync(resolve(repoRoot, testEntry.path))) {
      errors.push(
        `${testLabel} cites missing path ${typeof testEntry.path === 'string' ? testEntry.path : ''}`
      );
      continue;
    }
    const text = readFileSync(resolve(repoRoot, testEntry.path), 'utf8');
    if (!text.includes(testEntry.name)) {
      errors.push(`${testLabel} name is absent from ${testEntry.path}`);
    }
  }
  const headingTargets = [];
  if (isObject(concept.spec)) headingTargets.push([`concepts[${conceptIndex}].spec`, concept.spec]);
  if (Array.isArray(concept.additionalSpecs)) {
    concept.additionalSpecs.forEach((spec, specIndex) => {
      headingTargets.push([`concepts[${conceptIndex}].additionalSpecs[${specIndex}]`, spec]);
    });
  }
  for (const [label, spec] of headingTargets) {
    if (
      !isObject(spec) ||
      typeof spec.path !== 'string' ||
      spec.path.startsWith('legacy:docs/') ||
      !existsSync(resolve(repoRoot, spec.path))
    ) {
      continue;
    }
    if (typeof spec.heading !== 'string' || spec.heading.length === 0) {
      errors.push(`${label} lacks a nonempty heading`);
      continue;
    }
    const line =
      readFileSync(resolve(repoRoot, spec.path), 'utf8').split(/\r?\n/u)[spec.lineStart - 1] ?? '';
    if (!line.includes(spec.heading)) {
      errors.push(`${label} heading is absent from its cited line`);
    }
  }
}

const counts = {
  duplicates: data.duplicates.length,
  stale: data.stale.length,
  orphans: data.orphans.length,
  conceptsWithoutTest: data.concepts.filter(
    (concept) => Array.isArray(concept.tests) && concept.tests.length === 0
  ).length,
};
if (
  !isObject(data.counts) ||
  Object.entries(counts).some(([key, value]) => data.counts[key] !== value)
) {
  errors.push('counts object does not match the counted arrays');
}

if (errors.length > 0) fail(`schema error: ${errors.join('; ')}`);
console.log(JSON.stringify(counts));
