# NanoHost Journal

This journal creates `server/extensions/nanohost/state.sqlite` in the Data Root. The database holds the identities and transport Tokens of a Host, its target and session placement, the receipts and sequence evidence of Workers, the results of image work, and the bindings of persistent storage. The shared storage worker opens it. [`nanoHostStoreDescriptor`](../../../src/storage/nanohost-store-descriptor.ts) lists the tables that must exist before Core serves it.

- Every foreign key here joins two NanoHost tables. The database refers to a Workspace or a Turn only by its ID.
- `harness_instance_records` allows multiple Harnesses per Sandbox (including multiple instances of the same compatibility kind), indexed by `harness_instance_records_sandbox_idx` on `sandbox_runtime_id` (`0003_multi_harness_sandbox`).
- A storage binding names one Sandbox and the creator's work slot (`current_work_slot_ref`). Each attachment has one contributor that reserved it (`reservation_launch_id`), while later Workers join as contributors (`reservation_launch_id` is NULL) with their own `work_slot_ref` on `worker_storage_contributors` and `sandbox_participants`. Releasing an attachment keeps the contributors, because they still decide who may use the storage again.
- `inspected_generation` and `inspected_layout_digest` say which attachment and which layout the Host had when Core last admitted the storage for another Sandbox.
- `lifecycle_original_commits.intent_json` stores versioned (`schemaVersion: 1`) Draining records (`sbx-drain:<sandboxRuntimeId>`, holding the frozen admitted sibling set and `cutoffAt`), per-participant close records (`sp-j1:<sandboxRuntimeId>:<participantId>:<closeRef>`, holding `closeDeadlineAt`), and per-participant disposal records (`sp-j2:<sandboxRuntimeId>:<participantId>:<closeRef>`). Pre-existing `sp-j1:` rows without `schemaVersion` or `closeDeadlineAt` mean the deadline was not recorded.

[The journal guide](../../README.md) tells how to add a migration.
