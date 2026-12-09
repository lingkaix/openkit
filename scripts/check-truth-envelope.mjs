#!/usr/bin/env node
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  boundaryDiagnostic,
  checkTruthModel,
  readRepoFile,
  serializeTruthModel,
} from './lib/truth-model.mjs';

const GENERATED_INDEX = 'docs/core/truth-index.json';
const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const rootIndex = args.indexOf('--root');
const repoRoot = rootIndex === -1 ? defaultRoot : resolve(args[rootIndex + 1]);
const result = checkTruthModel(repoRoot);
try {
  const generated = serializeTruthModel(result.model);
  const current = readRepoFile(repoRoot, GENERATED_INDEX);
  if (current === null) {
    result.diagnostics.unshift({
      class: 'generated',
      path: GENERATED_INDEX,
      message: `${GENERATED_INDEX} is missing or not a regular file`,
    });
  } else if (current !== generated) {
    result.diagnostics.unshift({
      class: 'generated',
      path: GENERATED_INDEX,
      message: `${GENERATED_INDEX} is not current`,
    });
  }
} catch (error) {
  result.diagnostics.unshift(boundaryDiagnostic(repoRoot, error));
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
