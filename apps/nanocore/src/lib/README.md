# Library

This directory holds existing functions that several modules use. Keep new behavior with its owner.

- `store-errors.ts` defines the shared record-absence errors.
- `bounded-text.ts` counts bytes in the JSON representation of whole characters and handles continuation cursors for History and Internal Agents.
- `loopback-host.ts` identifies loopback hosts. Each caller decides which peer or address to check.
- `uuid.ts` computes UUID v5 and parses namespace bytes. The Light App kernel chooses the names and namespaces for Apps and records.
- `redaction.ts` masks credentials and secret-named fields in JSON values and text while keeping safe JSON bytes unchanged. Operations Host-path and private-address scrubbing stays in `../administration/operations-redaction.ts`.

## Verification

Run the nearest tests of the consumers affected by a change, followed by the package gates in the NanoCore source guide.
