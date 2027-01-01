function offer(name: string | null | undefined, id: string) {
  const title = name?.trim();
  return title ? ([title, `(${id})`] as const) : ([id] as const);
}

/** The one form for a Workspace a person chooses or joins. */
export function workspaceOfferText(name: string | null | undefined, id: string): string {
  return offer(name, id).join(' ');
}

/** Renders that form. An empty name shows the id. */
export function WorkspaceOfferLabel({ name, id }: { name: string | null | undefined; id: string }) {
  const [title, suffix] = offer(name, id);
  return (
    <span className="wrap-anywhere">
      {title}
      {suffix && (
        <>
          {' '}
          <span className="text-xs text-fg-muted">{suffix}</span>
        </>
      )}
    </span>
  );
}
