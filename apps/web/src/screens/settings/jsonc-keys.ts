import type { Node as JsoncNode } from 'jsonc-parser';

/**
 * Returns every decoded key repeated within a JSONC object AST node (including `\uXXXX` escapes),
 * optionally restricted to `onlyKeys`.
 */
export function findDuplicateJsoncKeys(node: JsoncNode, onlyKeys?: ReadonlySet<string>): string[] {
  if (node.type !== 'object' || !node.children) return [];
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const prop of node.children) {
    if (prop.type !== 'property' || !prop.children || prop.children.length < 1) continue;
    const key = prop.children[0]?.value;
    if (typeof key !== 'string') continue;
    if (onlyKeys && !onlyKeys.has(key)) continue;
    if (seen.has(key)) {
      if (!duplicates.includes(key)) duplicates.push(key);
      continue;
    }
    seen.add(key);
  }
  return duplicates;
}

/** Throws when a JSONC object node repeats any decoded key (or any key in `onlyKeys`). */
export function assertNoDuplicateJsoncKeys(node: JsoncNode, onlyKeys?: ReadonlySet<string>): void {
  if (node.type !== 'object' || !node.children) throw new Error('Expected JSONC object.');
  const duplicates = findDuplicateJsoncKeys(node, onlyKeys);
  if (duplicates.length > 0) throw new Error(`Duplicate key ${duplicates[0]}.`);
}
