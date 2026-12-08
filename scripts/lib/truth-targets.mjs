import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const LIFECYCLE_CONTRACT = 'docs/core/lifecycle-contract.json';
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
