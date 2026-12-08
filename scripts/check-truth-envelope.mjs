#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkTruthModel, serializeTruthModel } from './lib/truth-model.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
const result = checkTruthModel(repoRoot);
const generatedPath = resolve(repoRoot, 'docs/core/truth-index.json');
const generated = serializeTruthModel(result.model);
if (!existsSync(generatedPath)) {
  result.diagnostics.unshift({
    class: 'generated',
    message: 'docs/core/truth-index.json is missing',
  });
} else if (readFileSync(generatedPath, 'utf8') !== generated) {
  result.diagnostics.unshift({
    class: 'generated',
    message: 'docs/core/truth-index.json is not current',
  });
}
result.counts = {};
for (const diagnostic of result.diagnostics)
  result.counts[diagnostic.class] = (result.counts[diagnostic.class] ?? 0) + 1;
const ok = result.diagnostics.length === 0;
// The authority census is advisory and never changes the exit status.
const authorityClaims = { total: result.authorityClaims.length };
for (const { kind } of result.authorityClaims)
  authorityClaims[kind] = (authorityClaims[kind] ?? 0) + 1;
console.log(
  JSON.stringify(
    { ok, counts: result.counts, diagnostics: result.diagnostics, advisory: { authorityClaims } },
    null,
    2
  )
);
if (!ok) process.exit(1);
