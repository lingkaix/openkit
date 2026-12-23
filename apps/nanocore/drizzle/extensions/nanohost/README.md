# NanoHost storage journal

This journal provisions `server/extensions/nanohost/state.sqlite` under the Data Root. Migration `0001` drops the view `participant_launches`, which only retired readers used. Migration `0002` adds to `worker_storage_bindings` which attachment and layout the Host had when Core last admitted the storage for another Sandbox. Its baseline owns transport identities and token records, native target and session placement, Worker receipts and sequence evidence, image results, and persistent storage associations.

The NanoCore owner descriptor [`nanoHostStoreDescriptor`](../../../src/storage/nanohost-store-descriptor.ts) lists the tables required for serving. The shared storage worker controls provisioning, existing-only serving opens and the durable commit acknowledgement. Kernel grants and work-owner publication remain with their existing owners. All six foreign keys in this journal connect only NanoHost tables. The covered-close acknowledgement belongs to its RuntimeTarget and is removed with that target.

A Volume binding names one Sandbox and its selected work slot. Each attachment generation has one reservation contributor, identified by `reservation_launch_id`. The contributor row supplies the original Thread even when another contributor shares the slot. Recovery reads only the reservation for the held generation. An exact release clears the attachment, not the contributor history that still gates reuse.

This baseline is staged for the v0.2.0 fresh-root cutover. The serving switch requires the shared worker and the NanoHost handlers to use the admitted extension owner.
