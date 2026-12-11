type Wake = (workspaceId: string, goalId: string) => void;
const byClient = new WeakMap<object, Map<string, Wake>>();

/** The live coordinator consumes only post-commit Task wake hints. Boot re-reads the durable fact. */
export function registerTaskTerminalWake(client: object, dataRoot: string, wake: Wake): void {
  const roots = byClient.get(client) ?? new Map<string, Wake>();
  roots.set(dataRoot, wake);
  byClient.set(client, roots);
}

export function postTaskTerminalWake(
  client: object,
  dataRoot: string,
  workspaceId: string,
  goalId: string
): void {
  const wake = byClient.get(client)?.get(dataRoot);
  if (wake) queueMicrotask(() => wake(workspaceId, goalId));
}
