# @openkit/knowledge-ui

This package renders a browser for Knowledge: a list, search, preview, editing and import. It knows nothing of OpenKit's client, Policy or Workspaces. `KnowledgeScreen.tsx` in the Web app uses it.

A host implements `KnowledgeClient` from `src/client.ts` and gives it to `KnowledgeBrowser`:

- `list` and `search` return one page with a `nextCursor`, or `null` when there is no more. Only then does the browser hide "Load earlier".
- `read` returns the text and its version. An image or a PDF needs a `contentUrl`, not text.
- `importFile` gets a `Blob`, and the package does not copy its bytes.
- The preview keeps paragraphs and indentation. The editor saves pages with uniform CRLF line breaks as CRLF and other pages as LF.
- `saveText` names the version that was read. When the page changed since then, the host rejects with `{ kind: 'version-conflict', currentVersion }`, and the browser shows the current version.
- When a reply is lost, a host can reject with `new UnknownKnowledgeSave(retry)`. The browser offers to retry the same edit. The host keeps the original command, and later typing remains in the editor.
- A host with its own editor can provide `renderEditor`. It receives the opened page and a callback for the newly read page. The host owns the draft, saving, status and retry controls while this editor is open. Other hosts keep the built-in editor.
- A host can provide `importState` to disable the file picker and show an import notice beside it while the result is unresolved.
- `extensions` lets the host add its own parts to the header and to each entry, for example a review or a history.

A new search or folder owns its results, cursor and errors. Retry repeats a failed request. Import has a separate notice. Only a successful read replaces a preview. A page choice during a save waits for success and yields to further typing. A late reply cannot reopen a page or replace a newer draft. When you keep typing while saving, the next save uses the returned version.

Run `pnpm --filter @openkit/knowledge-ui test`.
