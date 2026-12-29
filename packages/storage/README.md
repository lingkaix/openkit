# Storage

`@openkit/storage` reads and writes files for Core so that a link, a concurrent change or a crash does not lead to the wrong bytes. It decides nothing: who may read, what is published, what is kept and when space is reserved is the matter of the caller. The [storage guide of NanoCore](../../apps/nanocore/src/storage/README.md) tells where the records lie.

## File helpers

`local.ts` has the helpers that NanoCore uses. The comment of each one says exactly what it checks and what stays with the caller. They follow these rules:

- A path must not lead through a symbolic link, and a file must be an ordinary file. An exact read verifies its bytes with a second bounded pass over the open descriptor, confirms EOF and unchanged descriptor metadata and path binding, and rejects any detected change without retrying; a timestamp match alone never proves stability, and callers requiring content integrity still verify their expected digest independently.
- A helper whose result must survive a crash writes a temporary file, synchronizes it, renames or links it, and synchronizes its directory. When the last step fails after the rename, the outcome is uncertain; the caller must look and must not assume a rollback.
- Names with `canonical` or `durable` are for records that stay. Names with `private` are for temporary trees, which are not synchronized: a crash loses them.
- A helper that needs space gets the reservation of the caller. When it cannot prove that it cleaned up, it does not give the space back.
- Many helpers have an asynchronous form. New code on the main thread uses that one.

`private-tree.ts` is a small entry of its own, so the Worker software can use it without the rest.

## Shared types and limits

`contract.ts` holds `STORAGE_LIMITS`, `StorageContent`, and `StorageFailure`, which NanoCore and the file helpers share.

## Portable ByteStore contract

`byte-store.ts` exposes the portable `ByteStore` contract from the package entry point (`index.ts`) using the existing `ContentReference` shape with no new persisted format:

- `createLocalByteStore` binds a local root to one mount scope. It opens each path component without following links, checks the byte limit before allocation and verifies the file binding and SHA-256 digest before returning the bytes.
- `createMemoryByteStore` provides a second in-memory implementation of the same `ByteStore` contract for deterministic portability and backup-replication proofs.
- `ByteStoreLeaseManager` issues read leases for one owner, Knowledge Base, mount and path prefix. The manager checks its own clock and emits `lease.issued` and one terminal event, `lease.expired` or `lease.revoked`, even if nobody reads.
- `store.verify` checks a replica against a `ContentReference`. `replicateVerifiedBackup` copies and verifies the target bytes. Verification alone cannot prove independent custody: two stores can name the same entry. `ByteStore` does not remove executor files.

## Verification

Run `pnpm --filter @openkit/storage test`. A helper that moves here brings its own test on real files. The package has a coverage threshold of its own, and tests of NanoCore do not count for it.
