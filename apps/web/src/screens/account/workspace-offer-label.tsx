/** The one form for a Workspace a person chooses or joins. */
export function workspaceOfferText(name: string | null | undefined, id: string): string {
  const trimmed = name?.trim() ?? '';
  if (!trimmed) return id;
  return `${trimmed} (${id})`;
}

/** Renders that form. An empty name shows the id. */
export function WorkspaceOfferLabel({ name, id }: { name: string | null | undefined; id: string }) {
  return <span className="break-words">{workspaceOfferText(name, id)}</span>;
}
