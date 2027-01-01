import { workspaceOfferText } from './workspace-offer-label';

/** Token access keeps a name that is not an email address and not the Workspace id. Equal names stay. */
export function tokenWorkspaceChoices(workspaces: readonly { id: string; name: string }[]) {
  return workspaces.flatMap(({ id, name }) => {
    const label = name.trim();
    return label && !label.includes('@') && label !== id
      ? [{ id, label: workspaceOfferText(label, id) }]
      : [];
  });
}
