# Storage Schemas

This directory holds the TypeScript form of the tables in the Core, User and Workspace databases. The SQL in [the native journals](../../../drizzle/README.md) creates the tables; keep these definitions the same as the result of applying it. The tables of a Light App and of the NanoHost extension store are described only in SQL and by their owners.

## Rules

- Each table belongs to one owner, and that owner writes it through its storage operations. A definition here gives nobody the right to read or write.
- The tree mixes the scopes. Never create every table in every database, and never run `drizzle-kit generate` against it.
- Export a table from `index.ts` only when code uses it.
- Add a constraint or an index only when a current read or rule needs it.
- Stored JSON tolerates additional descriptive fields. The input of a command does not.
- A route Token is stored only as its SHA-256.
- A Vault grant always says how it came to be: `issuance` is `target` or `imported-history`. There is no default.

## Receipts of commands

The table `idempotency_requests` keeps the receipt of a command, so a repeat gets the first result. A receipt lives for seven days unless its operation says otherwise. The receipt of an outside message (`channel.inbound`) has no expiry, and a unique index allows one for each message, so Core never takes the same message twice. An expired receipt cannot prove what an earlier request did, so its owner has to refuse or to prove the result from another record.

## Verification

Run the tests of the owner of the table, and then the package gates in the [NanoCore source guide](../../README.md).
