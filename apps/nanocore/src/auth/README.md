# Identity And Access

This directory finds out who calls, and whether that caller may do what they ask. It also owns people, sessions, access Tokens, the first setup, and the identity of a NanoHost.

## Who calls

`request-authentication.ts` and `middleware.ts` authenticate Core callers. A browser uses a session cookie of Better Auth. The `openkit-ops` command line, an outside agent at `/mcp`, and other clients use an `okt_` Token. In local mode Core answers only requests from the machine itself. Where implicit sign-in is allowed, a request without an `Authorization` header is the local person; a request with a wrong Token is refused. `/mcp` always needs a Token.

`POST /api/channels/program` uses the same transport and local peer checks. Only the [Channel extension](../../../../packages/channels/README.md) verifies its connection key. A session, an implicit local identity or a Core Token cannot replace it.

- Core reads an access Token only from the `Authorization` header, never from a query, a body or a cookie. The setup Token is different: it is a field of the one request that uses it, `bootstrap.consume`.
- A Token arrives only over an encrypted connection or from a real loopback peer. The socket decides, not the URL or the Host header.
- Core stores only the hash of a Token and reads the record again for each request, so a withdrawal counts at once.
- Every authentication failure has the same answer.
- `better-auth.ts` needs a `BETTER_AUTH_SECRET` of at least 32 characters in server mode. It accepts the browser origins `server.publicBaseUrl` and `server.cors.origins`; `BETTER_AUTH_URL` replaces the first one for authentication only. Sign-up works only with `auth.signup.enabled: true`, and not before the first setup. `better-auth.ts` and `sign-in-limiter.ts` enforce source and per-account rate limits across authentication routes regardless of `NODE_ENV`; `auth.trustedProxyHops` sets how many rightmost proxy hops are trusted as the client source, and zero uses the socket peer.
- A new session of a person is stored only after their personal Workspace exists.
- The public answer to a refused sign-in says little, because a stranger reads it too. An administrator reads the reason with `user.sign-in-read`: `canonical-user-records.ts` gives the stored facts, and `sign-in-limiter.ts` gives the waiting time and the last refusal, which are gone after a restart. Core creates one limiter in `../composition/compose.ts`, so sign-in and this read use the same one.
- `better-auth.ts` opens only the nine sign-in paths the product uses (`POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`, `POST /api/auth/sign-out`, `GET /api/auth/get-session`, `POST /api/auth/change-password`, `POST /api/auth/update-user`, `GET /api/auth/registration/open`, `POST /api/auth/registration/lookup`, and `POST /api/auth/registration/complete`); every other path or method under `/api/auth/` answers 404 before reaching the library.

## What a Token may do

`credentialPresets` in `../policy/default-policy.ts` is the list of Token scopes:

| Scope | Workspaces | Writes | Outside agents (`/mcp`) |
| --- | --- | --- | --- |
| `server-admin` | as an administrator | yes | no |
| `user` | the current ones of the person | yes | yes |
| `workspace` | the listed ones | yes | yes |
| `workspace-readonly` | the listed ones | no | yes |

A [Channel Token](../../../../docs/core/identity.md#inbound-credentials) belongs to one integration and one confirmed pair of ends. The Channel port uses its identity, not a bearer credential. Neither bearer authentication nor `token.rotate` accepts it; attempting to rotate a Channel Token, an already-rotated Token, or an ended Token returns `409 access_token_not_rotatable` while a missing Token stays `404 access_token_not_found`. Ordinary integration Tokens have no Channel binding. A Token issued through browser sign-in keeps its consented `client_name` (carried forward on `token.rotate`), which Thread participant reads show in brackets after the person's agent name without granting any authority.

A Token never does more than its person may do now, and every issuer before it must still be valid. An administrator Token counts as an agent, also when a person owns it: it cannot answer an approval, it receives `403 human_session_required` on operations that require a signed-in person (such as `workspace.ownership-transfer`, cascade confirmation, or `server-admin` Token issuance), and it can manage supply only after the server owner allowed that with `token.set-delegation` (`409 access_token_not_delegable` for an ineligible owned Token; `403` with sign-in guidance when the server owner calls with an ordinary administrator Token). Creating a Token for MCP with `server-admin` scope returns `400 token_scope_not_for_mcp`, unverified Workspace membership returns `409 access_token_owner_unverified`, and a `workspace-readonly` Token that holds read authority for a Workspace receives `403 write_access_required` when write access is the sole refusal cause. A signed-in administrator can manage people, Tokens and supply directly. In local mode the local user is the administrator.

## What a caller may do

- `../policy/default-policy.ts` holds the shipped credential presets, baselines, and entry ceilings for operations.
- `../policy/authority-evaluator.ts` holds the single lineage, administrator, credential, and Policy Kernel evaluator shared by `../policy/operation-authorizer.ts` (Main snapshot) and `identity-tx.ts` (off-Main SQLite transactions).
- `../policy/operation-authorizer.ts` decides for each request with the current facts: Token, membership, Policy, and the audience of the Thread. The rules are in `../policy/`.
- An administrator can work in an active Workspace without a membership. The answer still shows the real membership.
- A caller who may not see a Workspace or a Thread gets the same answer as for one that does not exist.
- A live event stream checks access again before each event and ends with it.

## Records of people and Tokens

`identity-storage.ts` and `identity-tx.ts` run the reads and writes of identity in the storage worker. The files with `codecs` in their name describe what crosses to the worker; it never gets a password or a Token, only a hash. Each change is stored in one transaction with its Audit event. Workspace bindings live in the `token_workspaces(token_id, workspace_id)` child relation in Core: `workspace` and `workspace-readonly` Tokens require a non-empty set, `server-admin` and `user` Tokens require none, and reads, writes, rotation, admin recovery, and whole-deployment restore enforce those bounds in the same transaction.

- The exchange in `mcp-oauth.ts` uses the same Token transaction for a person's own client. It requires current membership in each selected Workspace and gives the client an integration identity.
- `credential-operations.ts` lists, issues, rotates and withdraws credentials.
- `user-lifecycle.ts` disables a person: the sessions and the Tokens end in the same transaction.
- `bootstrap-*.ts` own the first setup. Core gives out a setup Token only while no person exists, and stores its hash. The Token works once and expires after a day; when it has expired unused, the next start gives out a new one. After the first setup only `admin-recovery.ts` can repair a lost administrator access. The first owner, their password and their first administrator Token are created in one transaction. The file with the setup Token is removed first, because a file and a transaction do not change together. When the answer is lost, Core shows no secret and does not try again.
- `membership-copy.ts` checks captured memberships, invitations and managed audiences before publication and revokes pending invitation proofs. A Workspace restore checks the current Server Users, registry owner and Server Policy. A deployment restore checks those facts in the copy. A disabled captured owner keeps an active membership but has no access. An administrator can recover a shared Workspace with `workspace.access-recover`.
- `better-auth-native.ts` ends sessions and verification codes without changing captured Users. Only a User active on both sides keeps sign-in credentials from the replaced deployment. Without that proof, use `openkit-operator admin recover-access` for an active User. `identity-tx.ts` checks each Token and its issuer chain on both sides and revokes every Channel Token on whole-deployment restore (`A-STO-123`).
- `admin-recovery.ts` makes a new administrator credential while the server is stopped. It writes the credential to its file before it stores the hash.

## The NanoHost

A NanoHost has Tokens of a class of its own (`nanohost-transport`). No App route accepts one, and no other Token opens the Host connection.

- `../hosts/nanohost-operations.ts` enrolls a Host and issues, rotates and withdraws its Token.
- `../hosts/nanohost-transport-sink.ts` writes the Token into one of two credential files, which a rotation uses in turn, with the mode `0600`.
- `../hosts/nanohost-place.ts` decides whether a connecting Host gets the place. Core works with one connection of a Host at a time. While that one answers, Core refuses another one (`nanohost_transport_host_connected`); when it gives no sign of life, Core closes it and the new one takes its place.
- `../hosts/nanohost-transport-session.ts` knows the connection that has the place. This state lives in the process, so a Host connects again after a restart.
- `../hosts/nanohost-transport-admission.ts` checks a Host that connects: its Token, its release, and that it is the Host that the configuration names. A Host with another identity is refused before anything is stored (`nanohost_transport_other_host_configured`), so a machine that was replaced cannot take the place of the new one. `../hosts/nanohost-refusal-log.ts` logs each reason of a refusal once until a Host is admitted (`nanohost_transport_admission_refused`).
- `../hosts/nanohost-calls.ts` knows when this process last heard of each Host, also of one that Core refused. An administrator can fence a Host only after ten minutes without a call (`../hosts/host-fence.ts`).
- `../hosts/nanohost-transport-lifecycle.ts` ends a rotation: when the new Token has proved itself, the old one ends, and an aborted rotation brings back only a Token that was not withdrawn.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/auth src/storage/identity-storage.contract.test.ts src/storage/bootstrap-token.test.ts src/storage/admin-recovery.test.ts src/storage/better-auth.test.ts`, and then the contract tests of access in `src/contract/`. A test of the recovery uses a temporary Data Root and never a running NanoCore.
