/** Both ways of granting Token access require a name that identifies just one Workspace. */
export function tokenWorkspaceChoices(workspaces: readonly { id: string; name: string }[]) {
  const names = workspaces.map(({ name }) => name.trim());
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return workspaces.flatMap(({ id }, index) => {
    const label = names[index];
    return label && !label.includes('@') && label !== id && counts.get(label) === 1
      ? [{ id, label }]
      : [];
  });
}
