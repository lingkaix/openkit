# Artifact File Storage

This directory owns admission and exact-byte payload operations for arbitrary-file Artifacts. The existing Artifact record, Item, Review and command receipt retain product authority. A private staged file does not prove acceptance.

`file-admission.ts` counts actual bytes against one upload submission or one Worker file and reserves staging, extraction, derivative and publication capacity against the current filesystem and server reserve. A reservation remains held until publication or proved cleanup. Existing on-disk staging reduces available capacity after restart.

`file-payload.ts` streams into the existing `workspaces/.staging` namespace without text conversion. It checks actual size and digest, applies backpressure and cancellation, synchronizes the completed payload and removes incomplete request files. The caller retains reservation ownership. Its byte counter and integrity/cleanup error classes remain here; the shared Storage owner executes the same pipeline, descriptor lifetime and durable request cleanup through concrete inputs. Version publication also uses Storage for synchronous private directory creation and removal; Artifact metadata, lineage and handled compensation decisions stay here.

`file-records.ts` resolves the path of one version, and never substitutes another version.


Run `pnpm --filter @openkit/nanocore exec vitest run src/storage/artifacts --maxWorkers=1` through the backlog CPU slot helper. `file-contract.test.ts` verifies the integrated shared Artifact schema. `src/storage/artifacts.test.ts` covers acceptance, replay, audience and delivery of versions.


`worker-credential-scan.ts` defines the generic bounded digest-window seam. Core selects original credential proof and uses the existing supervised retrieval service to scan private staged originals with overlap. The sidecar receives generic window lengths, encodings, digests and bounds only. Exact literal comparison remains in the streaming Core stage. Complete range coverage and an asynchronous complete-original digest check precede publication; failed or limited comparison never grants admission.

`file-records.ts` also supplies a complete bounded UTF-8 representation for existing text consumers. It preserves a BOM, refuses invalid UTF-8, verifies the exact original and refuses processor overflow. Model follow-up text remains at most 2,048 original bytes and 50 lines. The existing inline Material apply writer can consume at most 16,777,216 bytes through its separate server-side text processor. This never changes file admission or raw-output accounting and never truncates a complete-content proof.

Review refinement and redo require exact Worker input. Until file snapshot delivery supplies the original, an original without complete verified inline text proof (at most 2,048 bytes and 50 lines) returns `artifact_input_unavailable` before Review claim, checkpoint, receipt, scheduler or Turn effects. Download and other Review decisions remain available under their existing owners.

The follow-up limit also applies to retained inline bodies. Historical receipt validation can inspect the retained original request without starting a new Worker; only a new follow-up is subject to the current delivery admission. Conversation previews identify omitted bytes and allocate only a bounded UTF-8 prefix of retained inline content.

`artifact-folder-cache.ts` publishes a complete disposable ZIP tree and inventory beneath the exact source version. It verifies the original and complete tree before reuse. Its private interface supplies verified paths and digests for existing Worker slots. `artifact.folder-extract` is explicit; `artifact.folder-read` pages at most 100 files. Both reuse current source authorization and the existing capacity owner. No extraction receipt or canonical folder record exists. Run `src/storage/artifacts/artifact-folder-cache.test.ts` with the focused parser suite.

ZIP processor defaults are a 30-second extraction deadline shared by explicit nesting, 32 MiB inventory accounting, 4,000,000,000 actual expanded bytes and 100,000 actual entries. Capacity admission reserves expansion, inventory and per-entry filesystem overhead against the shared configurable server reserve, whose default is 1,000,000,000 bytes. Cache verification has its own 30-second bound. A resource-bound refusal preserves the original and releases capacity only after cleanup is proved. Disposable member files do not require individual fsync; complete tree verification rejects an incomplete cache after restart. Canonical originals and retained Turn snapshots keep their durable synchronization requirements.

`readArtifactFileBytes` provides a synchronous complete-original read under a trusted native caller's explicit byte bound, using the same no-follow version and unchanged-file verification. Skill candidate JSON parsing uses its existing 64 MiB framing bound and fatal UTF-8 decoding. The Material text wrapper retains its separate 16 MiB cap and returns no partial text; these native reads do not supply model context.

`artifact-version-records.ts` owns the accepted versions of an Artifact. A row in `artifact_version_heads` accepts one version; the directory `artifacts/<artifact>/versions/<version>` holds its content in `payload` and its complete record in `version-record.json`. The storage worker writes that directory durably inside the transaction that adds the row, so every version that a reader can name can be read. A directory without a row belongs to a write that did not commit: no reader looks at it, and the next write of that version replaces it. The current version is the highest accepted one; there is no second copy of it.

Reads of a record check inline content against its digest and a file against its size. `../../artifacts.ts` verifies the complete file before it delivers the first byte, and `../../artifact-storage-operations.ts` holds the operations, their authority and their receipts.
