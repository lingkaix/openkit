import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const LIFECYCLE_CONTRACT = 'docs/core/lifecycle-contract.json';
const MEMBER_ARRAYS = ['transitions', 'protocols', 'premises', 'guarantees', 'retained_guarantees'];

/** Reads contract member IDs exposed by the lifecycle contract as `C-<member>`. */
export function readContractTargets(repoRoot) {
  const path = join(repoRoot, LIFECYCLE_CONTRACT);
  const contract = JSON.parse(readFileSync(path, 'utf8'));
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
