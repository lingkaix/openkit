import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { admit, readRepoFile } from './repo-reader.mjs';

export const LIFECYCLE_CONTRACT = 'docs/core/lifecycle-contract.json';
const CORE_DIR = 'docs/core';
// A promise is one list item that ends with its trace tag (`docs/core/README.md`, Anchors).
const PROMISE = /^\s*[-*] .*\(`(A-[A-Z]+-\d+)`; tier \d; enforced by: .+\)\s*$/u;
const MEMBER_ARRAYS = ['transitions', 'protocols', 'premises', 'guarantees', 'retained_guarantees'];

/** Lists contract member IDs of a parsed lifecycle contract as `C-<member>`. */
export function contractTargets(contract) {
  const targets = [];
  for (const key of MEMBER_ARRAYS) {
    for (const row of contract[key] ?? []) {
      if (typeof row?.id === 'string' && row.id !== '') {
        targets.push({
          id: `C-${row.id}`,
          kind: 'contract',
          member: row.id,
          source: LIFECYCLE_CONTRACT,
          writer: row.writer,
        });
      }
    }
  }
  return targets;
}

/** Reads contract member IDs exposed by the lifecycle contract as `C-<member>`. */
export function readContractTargets(repoRoot) {
  return contractTargets(JSON.parse(readFileSync(join(repoRoot, LIFECYCLE_CONTRACT), 'utf8')));
}

/** Lists the promises of the Core documents (`A-<area>-<n>`) with the document that states each one. */
export function corePromiseTargets(repoRoot) {
  if (admit(repoRoot, CORE_DIR) !== 'directory') return [];
  return readdirSync(join(repoRoot, CORE_DIR))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .flatMap((name) => {
      const source = `${CORE_DIR}/${name}`;
      return (readRepoFile(repoRoot, source) ?? '').split('\n').flatMap((line) => {
        const id = PROMISE.exec(line)?.[1];
        return id ? [{ id, kind: 'promise', source }] : [];
      });
    });
}
