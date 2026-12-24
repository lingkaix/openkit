# @openkit/knowledge-ui

This package renders a browser for Knowledge: a list, search, preview, editing and import. It knows nothing of OpenKit's client, Policy or Workspaces. `KnowledgeScreen.tsx` in the Web app uses it.

A host implements `KnowledgeClient` from `src/client.ts` and gives it to `KnowledgeBrowser`:

- `list` and `search` return one page with a `nextCursor`, or `null` when there is no more. Only then does the browser hide "Load earlier".
- `read` returns the text and its version. An image or a PDF needs a `contentUrl`, not text.
- `importFile` gets a `Blob`, and the package does not copy its bytes.
- `saveText` names the version that was read. When the page changed since then, the host rejects with `{ kind: 'version-conflict', currentVersion }`, and the browser shows the current version.
- `extensions` lets the host add its own parts to the header and to each entry, for example a review or a history.

Run `pnpm --filter @openkit/knowledge-ui test`.
