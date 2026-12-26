---
status: Accepted
id: mcp_browser_sign_in
date: "2026-12-26"
level: L1
decider: Connect sprint primary
ruling: "Connect sprint, 2026-12-26 01:33 UTC, sections 4.2 and 4.3, with the signed registration scope in the browser sign-in brief of 2026-12-26 and the rulings on browser-only responses and session authentication in OpenAPI."
discussion: "Remote MCP browser sign-in, issue #1122"
supersedes: none
---

# A desktop client connects with a Token issued after browser approval

## Question

How can a person connect a desktop client by entering the address of OpenKit and approving access in their browser, and later end that access in the existing list?

## Options

- Require an administrator to issue every Token by hand. This remains available but needs a protected way to transfer the secret.
- Use the separate authorization server package from the sign-in library. Rejected because it keeps its own clients, grants and Tokens.
- Fetch a document at a client-supplied address. Deferred because this entry has no approved way to read an arbitrary public address.
- Sign the registration and the preview, retain a single-use authorization code in memory and issue through the existing Token transaction. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6, D-P8 and D-P15. Identity A-IDN-4 to A-IDN-8, A-IDN-18, A-IDN-28 and A-IDN-29. The archived Browser OAuth clause of legacy:docs/specs/20260704-remote_auth_credential_bootstrap.md covers browser approval and code exchange.

## Choice

The browser signs the person in through the existing account boundary. The person sees the claimed name and return address, selects Workspaces, chooses access and confirms an end date. Approval returns a code bound to the exact request and the issuer. Only the exchange with the client’s proof key creates the ordinary integration Token. The person can find it by its Token ID. Denial returns only the refusal, issuer and client state.

## Premises

1. A public client can hold the verifier for one connection but cannot prove ownership of its claimed name.
2. The existing Token transaction checks the owner, membership and authority and records issuance. The existing verifier reads current access for every request.
3. A disconnected client can start again. Losing an unredeemed code therefore needs no recovery record.

## Effects

- The operation catalog adds `mcp.oauth-preview` and `mcp.oauth-approve` in `packages/protocol/src/operations.ts`, `packages/app-api-schemas/src/mcp-oauth-operations.ts` and `scripts/operation-stability.json`. Both use the human entry class and are excluded from the CLI and MCP tools.
- `apps/nanocore/src/openapi.ts` describes only the session cookie for operations whose credentials include the signed-in session and allow at most the local account in addition. The two browser operations are the only paths this changes.
- The `mcp` group of `NON_API_EXPOSURE_METADATA` adds GET for `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`, and POST for `/api/oauth/register` and `/api/oauth/token`. The challenge at `/mcp` points to discovery when available.
- `apps/nanocore/src/contract/mcp-browser-sign-in.test.ts` and `an-entry-that-is-turned-off-serves-nobody.test.ts` cover discovery, admission, exchange and withdrawal. These contracts implement the deferred Browser OAuth clause with signed dynamic registration in place of client metadata documents for this entry. The first-release manual method remains available.
- `tests/openkit-skill-interface.test.mjs` adds both browser operations to the closed lists for MCP and the administrator CLI.

## Reasoning

The Workspace invitation page already preserves a request across sign-in, and the credential list already identifies a Token after issuance. Reusing both lets the browser display the decision without keeping the Token secret. The signed registration avoids writing data for anonymous callers. A one-minute code can be claimed before any asynchronous work, so concurrent exchanges cannot issue twice.

Client registration keeps the request size limit and has no per-peer rate limit. In the default App deployment, Core sees the same proxy as the peer for every client. Registration validates a bounded request and signs the result once without storing a client record.
