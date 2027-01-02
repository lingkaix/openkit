# Files

This directory owns Workspace Materials, the bytes and versions of Artifacts, and the review and recovery of changed files. `artifacts.ts` owns uploaded-file staging and verified Artifact payload delivery, while Workspace Artifact records and off-main operations live in `../history/workspace-artifacts.ts`. `workspace-materials.ts` is the Materials surface of a Workspace.

## Entry files

- `workspace-materials.ts` is the Materials surface of a Workspace.
- `artifacts.ts` stages uploaded files and delivers verified Artifact payload bytes.

## Versions

A row in `artifact_version_heads` accepts one version of an Artifact. In the same write transaction, before moving the staged version directory into place, `acceptArtifactVersion` writes one `artifact.publish` Audit event into the owning Workspace's `audit_events` table with a bounded kind-only summary and deterministic identity `(workspaceId, artifactId, version)`. Staged Workspace Sync Reviews (`staged_workspace_reviews`) are not accepted Artifact versions; they omit `artifact.publish` and emit `workspace.review.stage` instead (`A-EVD-6`). The directory `artifacts/<artifact>/versions/<version>` holds its complete record in `version-record.json`, and its bytes in `payload` when the content is a file. The storage worker writes the directory to disk inside the transaction that adds the row, so every version that a reader can name can be read. The current version is the highest accepted one. No other version can take its place.

If a version loses its row, its publication remains in Workspace Audit even after Core removes the request receipt. History keeps the original and refuses to copy the Workspace or reuse that version. It does the same if it cannot determine whether the write committed. Only a complete directory for the next version with no publication or other evidence of acceptance can be removed or replaced after rollback.

A read of a record checks inline content against its digest and a file against its size. `artifacts.ts` checks the complete file before it delivers the first byte.

## Artifact files

- `file-payload.ts` receives an upload in `workspaces/.staging` without any change of its bytes, checks size and digest, and removes what an interrupted request leaves. A file that waits there is not accepted.
- `file-admission.ts` reserves the disk space for upload, extraction and publication, and keeps the server reserve free. The caller holds the reservation until the file is published or its remains are proved gone. A small record is written without a reservation; a full disk refuses the write, and the earlier file stays.
- `file-records.ts` finds and checks the payload of one version. `readArtifactFileText` gives a complete UTF-8 text up to the limit of its caller and refuses a larger or a different file; it never returns a part. `readArtifactFileBytes` does the same for bytes.
- `zip-snapshot.ts` and `artifact-folder-cache.ts` show the contents of a ZIP file as a folder. The folder is a cache below its version: Core checks the original and the whole folder before it uses it again, and it may be deleted. Extraction stops at its limits of time, entries and bytes, which stand in these two files, and leaves the original unchanged. An archive inside an archive stays a file.
- `../knowledge/worker-credential-scan.ts` describes the request that asks the retrieval process to look for digests of secrets in a private file. The process gets lengths and digests, never a secret.

## Verification

```bash
pnpm --filter @openkit/nanocore exec vitest run src/files src/storage/artifacts.test.ts --maxWorkers=1
```

Read the [source guide](../README.md) first.
