# Knowledge Package Format

A Knowledge package carries one Knowledge Base from a Workspace to another one. This directory holds its format: `format.ts` writes and checks the directory form, `archive.ts` packs it as an uncompressed tar file and receives one, and `markdown.ts` changes the links in a page. `../../knowledge/knowledge-package-service.ts` runs the export and the import. A package is not a backup and not an export of a Workspace.

## Format

The manifest names the format `openkit.knowledge-package` and its version (`schemaVersion: 1`), the Knowledge Base, its mounts, and every file with its size and digest. The writer needs a directory that does not exist yet, checks what it wrote, and removes only its own directory when it fails. The check refuses links, special files, a file that the manifest does not name, a missing file, and any other bytes. It reads the version before anything else, and it never runs a file or contacts a mount. The limits stand in `archive.ts` and `format.ts`; they count the manifest and the directories too.

## Import

- The target must be untouched: a notebook with only its first revision and its default page, no Sources and no Proposals, and the one mount that Core made for it.
- The whole package is checked before the target changes.
- A Source gets a new ID. A page keeps its path, which is its ID, and gets the target as its owner. The links and references change to match; text, code, labels and line ends stay as they are.
- A Review label in the package is not a decision of a person in the target.
- One new notebook revision takes over all pages and Source pointers. The audit and the receipt of the command record the import. A failure before that leaves the target unchanged.
- A package holds the current content, not its history. Import does not activate a remote mount.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/storage/knowledge-package
```

The fixtures hold frozen bytes. Do not produce them with the code under test.
