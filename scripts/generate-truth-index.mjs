#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectTruthModel, readRepoFile, serializeTruthModel } from './lib/truth-model.mjs';

const JSON_PATH = 'docs/core/truth-index.json';

const scriptPath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  const defaultRoot = resolve(dirname(scriptPath), '..');
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const rootIndex = args.indexOf('--root');
  const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
  const output = resolve(repoRoot, JSON_PATH);
  const { diagnostics, model } = collectTruthModel(repoRoot);
  const blocking = diagnostics.filter((diagnostic) => diagnostic.class === 'schema');
  if (blocking.length > 0) {
    for (const diagnostic of blocking) console.error(diagnostic.message);
    process.exit(1);
  }
  const text = serializeTruthModel(model);

  if (check) {
    const currentJson = readRepoFile(repoRoot, JSON_PATH);
    if (currentJson !== text) {
      console.error(`${JSON_PATH} is not current; run node scripts/generate-truth-index.mjs`);
      process.exit(1);
    }
    console.log('truth index is current');
  } else {
    writeFileSync(output, text);
    console.log(
      `generated ${JSON_PATH} (${model.units.length} stories, ${model.targets.length} targets)`
    );
  }
}
