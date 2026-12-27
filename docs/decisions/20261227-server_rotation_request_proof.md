---
status: Accepted
id: server_rotation_request_proof
date: "2026-12-27"
level: L2
decider: M2-ROTATION-READ under ENG-FORMAT-GRANT-020-1224
ruling: "M2-ROTATION-READ b81c9e39, R2 546054616208, verdict 49645e9188fd, LINE-M fab08401, 8ad3ca2a and 5b370f2c"
discussion: "Server MCP rotation request proof, lost reply, superseded requests and stopped restore, 2026-12-27"
supersedes: none
---

# Attribute each Server MCP rotation to its request

## Question

How can a Server recognize an earlier rotation after losing its answer, including when the caller supplies a different base version or the receipt has expired?

## Options

A live receipt can identify a request until expiry. The current version alone cannot identify its caller. Success Audit cannot establish equality. A single last key forgets earlier callers, allowing reuse on an updated base. A list without a known starting point cannot distinguish a lost first row from a pre-upgrade replacement. Retaining a value digest would let someone compare guesses outside Vault.

## Criteria

Engineering Doctrine D-P4, D-P6 and D-P15, Protocol A-PRT-101 through A-PRT-109, Vault A-VLT-4/6/12/23/30/32/33, Storage A-STO-35/36/42, Faults A-FLT-98 and Evidence A-EVD-4 apply.

## Choice

Use the ordinary receipt and Vault creation's private comparison against the original result. Each replacement commits the request key, digest of public choices and original transaction time beside its reference and resulting version. The migration records only the starting version for an older reference already above one. Vault checks every successor before treating a key as new. The current grant set cannot establish which grants the first write ended.

## Premises

A trusted installation with the earlier strict wire has no unresolved requests at cutover. A writer accepting the new wire without attribution breaks that premise even on an identical journal. The stopped operator establishes writer provenance, common lineage and exclusion independently of version numbers. A withdrawal or later replacement can make comparison unavailable. A complete loss of both histories is outside the proof.

## Effects

- The Core migration `0010_vault_server_rotations`, `apps/nanocore/src/storage/schema/vault-material.ts` and the Vault reference metadata entry in `docs/core/retained-format-register.json` add `vault_server_rotations(reference_id, material_version, request_key, input_hash, created_at)`. The last three columns are NULL together at an upgrade boundary. The primary key groups transitions by reference and version. Each non-null request key is unique.
- Under `apps/nanocore/src/vault/`, `vault-storage.ts` registers `vault.reference.rotate-server-command` for Core only. `server-mcp-vault-operations.ts`, `vault-backend.ts` and `vault-unlock-state.ts` order the private comparison and write for `vault.server-mcp-secret-rotate`. The public operation shape and receipt lifetime stay unchanged.
- `server-rotation-history.ts`, `server-rotation-restore.ts` and `vault-port.ts` check coverage and original live pairs for stopped comparison. The receipt owner transfers original receipts. Grant ending uses the existing Vault operation. Deployment admission, writer exclusion and publication remain separate decisions.
- `apps/nanocore/src/storage/vault-server-rotation.contract.test.ts` covers the owner decision and stopped comparison. `apps/nanocore/src/vault/vault-commit-decides.contract.test.ts` targets the registered Server write for answer loss.

## Reasoning

The reviewed base belongs in the public input digest. Putting it in the key would allow the same request to rotate twice. The transaction time distinguishes lost live evidence from ordinary expiry. Keeping the original version identifies the only value that can settle equality. Missing proof leaves the effect unknown.
