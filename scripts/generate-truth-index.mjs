#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectTruthModel, serializeTruthModel } from './lib/truth-model.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const rootIndex = args.indexOf('--root');
const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
const output = resolve(repoRoot, 'docs/core/truth-index.json');
const { diagnostics, model } = collectTruthModel(repoRoot);
const blocking = diagnostics.filter((diagnostic) => diagnostic.class === 'schema');
if (blocking.length > 0) {
  for (const diagnostic of blocking) console.error(diagnostic.message);
  process.exit(1);
}
const text = serializeTruthModel(model);
if (check) {
  let current = null;
  try {
    current = readFileSync(output, 'utf8');
  } catch {}
  if (current !== text) {
    console.error(
      'docs/core/truth-index.json is not current; run node scripts/generate-truth-index.mjs'
    );
    process.exit(1);
  }
  console.log('truth index is current');
} else {
  writeFileSync(output, text);
  console.log(
    `generated docs/core/truth-index.json (${model.units.length} stories, ${model.targets.length} targets)`
  );
}
