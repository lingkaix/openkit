/**
 * Maximum durable inline build-input blob length carried from Core to NanoHost (FORMAT-03).
 * Matches `host_object_blobs` storage and NanoHost `object_contract.rs` (`dockerfile_byte_length`).
 */
export const HOST_OBJECT_BLOB_MAX_BYTES = 262_144;
