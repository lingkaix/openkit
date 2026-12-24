# Attention notifications

This module implements [Communication](../../../../docs/core/communication.md). It records references to Pending Requests and observations of delivery attempts. Neither a claim nor a delivery proves a request outcome.

`attention.ts` registers Core operations on the shared storage worker. `attention-codecs.ts` checks retained records. The source, recipient and request identity select one reference. Only the current recipient can read it, and `delivery.ts` checks current access to the exact Gate before showing a reference or contacting the transport.

Core startup records each interrupted claim as `delivery-unknown` before scanning for pending work. A Gate commit wakes the scanner without supplying any authority. That scan is for people with a Discord pairing, because only they can get a delivery. The first page of a list request checks the pending work of its caller, with or without a pairing. The scan reads authorized Gates and reconstructs missing references.

A claim commits before transport contact. The [Discord transport](../channels/discord-rest.ts) checks current access and the binding again before sending an App link. A proved no-send failure permits an explicit retry with that exact attempt ID. An unknown result never permits an automatic retry.

Run `pnpm --filter @openkit/nanocore exec vitest run src/storage/discord-storage.test.ts src/storage/discord-pending.test.ts src/channels/discord-rest.test.ts`. The tests use isolated databases, signed requests to a local Core and a fake transport.
