# NanoHost Journal

This journal creates `server/extensions/nanohost/state.sqlite` in the Data Root. The database holds the identities and transport Tokens of a Host, its target and session placement, the receipts and sequence evidence of Workers, the results of image work, and the bindings of persistent storage. The shared storage worker opens it. [`nanoHostStoreDescriptor`](../../../src/storage/nanohost-store-descriptor.ts) lists the tables that must exist before Core serves it.

- Every foreign key here joins two NanoHost tables. The database refers to a Workspace or a Turn only by its ID.
- A storage binding names one Sandbox and the work slot in use. Each attachment has one contributor that reserved it (`reservation_launch_id`), and its row names the original Thread, also when others share the slot. Releasing an attachment keeps the contributors, because they still decide who may use the storage again.
- `inspected_generation` and `inspected_layout_digest` say which attachment and which layout the Host had when Core last admitted the storage for another Sandbox.

[The journal guide](../../README.md) tells how to add a migration.
