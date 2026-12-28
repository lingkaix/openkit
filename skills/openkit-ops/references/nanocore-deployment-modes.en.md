---
status: Accepted
---
# NanoCore Deployment Modes

This manual explains the two supported NanoCore product modes and their shared NanoHost worker-runtime boundary.

NanoCore has one product-mode axis:

- `local` uses one implicit local user for personal operation and development.
- `server` protects product APIs with configured authentication for shared or remote operation.

Real Worker Agent execution uses one configured NanoHost RuntimeTarget in both modes. NanoHost owns the stock OpenShell Gateway, private container backend, Runtime Epoch, shared Harness and Sandbox, and private Harness operations. NanoCore owns product admission, execution attempts, AgentSession continuity, durable runtime projections, and public APIs (`docs/core/architecture.md`, `docs/core/runtime-model.md`). NanoCore has no worker-runtime, placement, SSH lifecycle, Gateway-forward, direct Gateway, or sandbox-direct endpoint selector.

## Release Images And Container Catalog

OpenKit-owned container images are cataloged in `containers/images.json`.

Current artifact selection uses the shipped catalog. That catalog lists `app`, the extension base `worker-common`, and the repository deployment image `worker-runtimes`.

- `app` contains NanoCore, the public HTTP entrypoint, Web assets, migrations, and data-root templates.
- `worker-common` is the extension base with an empty runtime set.
- `worker-runtimes` is the current repository deployment image and contains Codex, Pi, OpenCode, and DeepSeek.

`test-env` is the repository test image and is not a deployment artifact.

Local development uses the local tags of the shipped catalog entries:

```text
openkit/app:dev
openkit/worker-common:dev
openkit/worker-runtimes:dev
```

A local build does not publish these images. GHCR publication is a separate, later version-tag release step. Production-style deployments should use an exact published version tag or digest-pinned image reference and should not use `latest`.

NanoCore reads `/usr/local/lib/openkit/release-identity.json` (including its `workerImage.reference` record) once at startup and hands that fact to setup checks, diagnostics, and fresh Agent template creation without re-reading the file while running. Changing `release-identity.json` takes effect only after restarting NanoCore (in production, deploying a new release container). A missing or invalid `workerImage.reference` does not prevent NanoCore from starting, blocks Agents that still reference `openkit/worker-runtimes:dev` with an explicit diagnostic while keeping source builds and operator-pinned Agents usable, and never rewrites existing operator Agent files.

For a published Worker image selected by its release-note digest, follow [Maintain Local Worker Images](nanocore-operations.en.md#maintain-local-worker-images) for the host platform step before preparation or import.

Use [Release Cookbook](https://github.com/lingkaix/openkit/blob/main/docs/cookbooks/release.md) for release tags and [Docker App Image](https://github.com/lingkaix/openkit/blob/main/docs/cookbooks/docker-app.md) for local app-image build, run, persistence smoke, and packaged UI checks.

## Shared Prerequisites

Install repository dependencies before running from source:

```bash
bash scripts/repo-init.sh
pnpm install
pnpm --filter @openkit/nanocore build
```

Create a persistent data root:

```bash
export OPENKIT_DATA_ROOT="$HOME/nano-data/openkit"
mkdir -p "$OPENKIT_DATA_ROOT"
```

Use `OPENKIT_DATA_ROOT/config/server.jsonc` for durable server and NanoHost transport configuration; Providers and Agents have their own files under `config/providers/` and `config/agents/`. See [NanoCore DATA_ROOT Config](nanocore-data-root-config.en.md).

Use `PORT` to select the NanoCore HTTP port. Use `OPENKIT_BIND_HOST` only when the selected Core mode and deployment intentionally expose NanoCore beyond loopback.

When running the release App, mount the persistent Data Root at `/data/openkit` and its protected backup directory at `/data/openkit.backups`. Keep Worker images separate.

For stopped-server administrator recovery, first stop the deployment through its normal operator workflow and confirm that no NanoCore process uses the mounted Data Root. Set `OPENKIT_APP_REFERENCE` to the exact repository and digest used to [install the current App](getting-started.en.md#configure-and-start-the-published-app).

Run both commands with that image and `openkit-operator` as the entrypoint. Mount the same Data Root read-write at `/data/openkit` in both containers. For the second command, also mount a private host output directory at `/recovery`.

```bash
OPENKIT_APP_REFERENCE='<published-app-repository>@sha256:<published-index-digest>'

docker run --rm --entrypoint openkit-operator \
  --mount type=bind,src=/absolute/path/to/openkit-data,dst=/data/openkit \
  "$OPENKIT_APP_REFERENCE" \
  admin recovery-users --data-root /data/openkit

docker run --rm --entrypoint openkit-operator \
  --mount type=bind,src=/absolute/path/to/openkit-data,dst=/data/openkit \
  --mount type=bind,src=/absolute/private/recovery,dst=/recovery \
  "$OPENKIT_APP_REFERENCE" \
  admin recover-access --data-root /data/openkit \
  --owner-user-id user_example \
  --expires-at <future-expiry-ISO8601> \
  --output /recovery/admin-recovery.json \
  --confirm issue-server-admin-token:user_example:<future-expiry-ISO8601>
```

Use the deployment's named volume instead of the first bind mount when it owns `/data/openkit`. The command refuses a held data-root lock and never stops NanoCore. Do not run it against a live mount, print or inspect the recovery envelope, or reuse an output path for a different owner or expiry. Pass the complete `0600` envelope directly through stdin to the bundled Skill's `credential.store`; only its Token enters endpoint credential storage. If the last unrestricted administrator loses their administrator credential through revocation or expiry while a Server Policy restriction is active, use this offline recovery command to issue a new administrator credential to an active unrestricted User. When the command cannot create, open, inspect or parse the envelope file, it refuses and writes the operator event `admin_recovery_replaced_error` with the failed stage and a redacted cause.

To set or correct the initial browser origin (`server.publicBaseUrl`) on a stopped server-mode Data Root before the first administrator completes bootstrap, run `openkit-operator bootstrap set-browser-origin` with one exact `http://` or `https://` origin (no wildcards, paths, queries, fragments, or credentials):

```bash
docker run --rm --entrypoint openkit-operator \
  -e OPENKIT_CORE_MODE=server \
  --mount type=bind,src=/absolute/path/to/openkit-data,dst=/data/openkit \
  "$OPENKIT_APP_REFERENCE" \
  bootstrap set-browser-origin \
  --data-root /data/openkit \
  --origin https://openkit.example.com
```

This command requires the exclusive data-root lock and explicit Server mode (from `config/boot.jsonc` with `mode: "server"` or `OPENKIT_CORE_MODE=server` on a fileless Server root), writes a `server.runtime/default` revision with a linked permission decision and system initialization Audit through the standing Server apply path, permits corrections while no administrator exists, and refuses once an administrator exists (after which origin changes use the normal administrator configuration path).

## Vault Startup

In both modes the Vault stores each encrypted value in the database of its owner. The raw 32-byte master key remains in an exact-`0600` file outside the Data Root and is configured through `vault.encryptedFile.keyFilePath`.

A missing, invalid, or wrong key leaves Vault locked and readiness degraded without exposing key or filesystem details. See [NanoCore DATA_ROOT Config](nanocore-data-root-config.en.md) for key creation, backup warnings, and the complete config shape.

## Core Modes

The source `start` and `dev` commands default `UV_THREADPOOL_SIZE` to `16`, matching the App image. Set it explicitly on the command to keep a different operator-selected value. A direct `node` invocation does not apply the source command's default.

### Local Mode

Local mode reuses the recorded canonical local User. Product APIs use that identity without a server-mode session cookie.

```bash
OPENKIT_CORE_MODE=local \
OPENKIT_DATA_ROOT="$HOME/nano-data/openkit-local" \
pnpm --filter @openkit/nanocore dev
```

Use local mode for development, personal desktop operation, and test deployments that do not need multi-user authentication.

### Server Mode

Server mode enables authenticated HTTP operation through Better Auth.

```bash
OPENKIT_CORE_MODE=server \
OPENKIT_DATA_ROOT="$HOME/nano-data/openkit-server" \
OPENKIT_BIND_HOST=0.0.0.0 \
PORT=3000 \
pnpm --filter @openkit/nanocore start
```

Use the public Web sign-in/bootstrap flow for the configured server origin. Keep passwords, session cookies and one-time bootstrap material in the browser or protected credential mechanism rather than shell arguments or printed HTTP headers.

## NanoHost Runtime

NanoHost can start with an empty Worker Image Store and establish its authenticated NanoCore connection before Worker images are available. The current pinned stock OpenShell Gateway may still access quay.io to obtain its Supervisor image during startup, before Gateway health and NanoCore readiness; the pinned [release manifest](https://github.com/lingkaix/openkit/blob/main/apps/nanohost/openshell/release.json) owns the image repositories, and it places the stock Supervisor and Sandbox images at quay.io while OpenKit's own Worker and App images come from GHCR. This is accepted upstream behavior: empty Worker-image storage does not mean completely offline startup. If bootstrap cannot reach the required registry, inspect the NanoHost/Gateway logs and host DNS, HTTPS and proxy access to quay.io; do not bypass TLS, change the pinned release or erase retained Worker data to repair it. Worker images are checked and imported at point of use; that path does not remove this stock Supervisor dependency. The private Docker daemon and Gateway must resolve names through the epoch projection of `/run/systemd/resolve/resolv.conf`; container `--dns` settings alone do not prove that daemon registry lookups work. A private-daemon error naming the host stub `127.0.0.53` indicates a resolver-projection defect. Preserve its startup evidence and correct that projection rather than replacing the host resolver or repeatedly restarting the failed epoch.

NanoCore accepts Worker Agent work only through the configured NanoHost identity and NanoHost-initiated authenticated HTTP/2 session. The NanoHost listener admits only transport and the three declared session families; both listeners reject direct `/api/worker-capabilities/*`. The App API remains on its HTTP/1.1 listener; `nanohost.bind` selects a separate native HTTP/2 listener on a different local port, while `nanohost.rendezvousUrl` is the endpoint advertised to NanoHost after any deployment mapping. The RuntimeTarget must be ready, predecessor-fenced, and fresh-empty before admission.

For HTTPS, use a separate issuer CA and a server leaf with `CA:FALSE`, `serverAuth` usage and the exact advertised host in its subject alternative names. Select the issuer CA as the NanoHost trust input. Do not present the CA itself as the server leaf. NanoHost reports `nanohost NanoCore TLS certificate verification failed` before admission when certificate verification fails. A successful request from another TLS client does not prove NanoHost verification. For `epoch rebuild hard bound exceeded`, follow [bounded NanoHost recovery](nanocore-operations.en.md#recover-a-nanohost-at-the-rebuild-bound); repeated starts do not renew that deadline.

Use [NanoHost Real-Use Host](https://github.com/lingkaix/openkit/blob/main/docs/cookbooks/nanohost-real-use-host.md) for the current reviewed-host workflow:

Supply the operator-selected host alias explicitly when following that source-checkout procedure. Its test-host examples are not a default target, and fixture teardown must not run against an existing persistent installation.

The cookbook owns authenticated NanoHost bring-up and idempotent teardown. It does not authorize manual Sandbox repair, direct database mutation, credential retention, or a second runtime path.

The selected authored AgentManifest supplies the exact Worker image, pull policy, native runtime binaries, adapter id, provider requirements, sandbox policy, and required capabilities. NanoCore has no deployment environment override for those fields.

A real remote worker input uses one credential-free HTTPS Git source and exact accepted commit. Private-repository credential injection requires a separately owned Vault-backed contract and is not implied by NanoHost setup.

For an existing enrolled host, use [installed NanoHost release replacement](nanocore-operations.en.md#replace-an-installed-nanohost-release) through an external Agent with this Skill and authorized host tools. Preserve its configuration and enrollment; the fixture workflow above is not persistent-host upgrade or recovery.

## Verification

Check that the App answers, then read its readiness with an administrator credential through the bundled CLI, run from the installed `openkit-ops` directory. While NanoCore is still starting its modules, `/api/health` answers HTTP `503` with `{"status":"starting","service":"nanocore"}` and mutating product work waits until every module has started; once started, `/api/health` answers HTTP `200` with `{"status":"ok","service":"nanocore"}`:

```bash
curl -fsS http://127.0.0.1:3000/api/health
scripts/openkit doctor
scripts/openkit ops call diagnostics.app --input - <<< '{}'
```

Run deterministic local verification with the package and repository gates documented in [NanoCore](https://github.com/lingkaix/openkit/blob/main/apps/nanocore/README.md).

Run the explicit real Task Mode gate only after accepting provider quota and supplying its required current artifact identities:

```bash
pnpm -w test:e2e:real-task-mode
```

## Administrator CLI And Remote MCP Access

To connect a desktop agent, enter the public address of OpenKit followed by `/mcp` in a client that supports Streamable HTTP. You can sign in through the browser or use a Token issued by an administrator.

### Sign in through the browser

1. Start the connection in your client. OpenKit opens in the browser. Sign in to the account whose Workspaces you want to share. In local mode the browser uses the local account.
2. Check the client name and the exact return address. The client supplies its name and OpenKit cannot verify it. Deny the request if you did not start it or do not recognize the address.
3. Select one or more Workspaces. Access starts read-only. Choose **Read and write** only if the client needs to make changes. Check the end date and shorten it if needed.
4. Choose **Approve** to return to your client. If the browser stays on OpenKit, choose **Continue to client** within one minute. If the code expires or the server restarts before the exchange, start again in the client.
5. To end access, open **Settings → Account → Access Tokens** and revoke the Token with the reference shown at approval. A client receives no refresh token. When access expires, sign in again.

Set `server.publicBaseUrl` to the origin that serves both the Web app and NanoCore. Use HTTPS outside loopback. Local mode requires a loopback origin. Keep the `mcp` entry enabled. A custom proxy must serve the Web app at `/oauth/authorize` with framing disabled and forward `/mcp`, every path under `/api`, `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server` to NanoCore. The client needs dynamic registration, proof key for code exchange (PKCE) with S256, and the resource parameter for the exact `/mcp` address. Use an HTTPS return address or an HTTP loopback listener. If the client needs to register again after a restart, start a new connection.

### Use a Token issued by an administrator

If browser sign-in is unavailable, use a client with a protected per-user static `Authorization: Bearer` header. An administrator issues the user's appropriately scoped Token through the supported Web procedure or this administrator CLI's named secret-safe sink. Transfer it into the client's protected credential configuration without prompts, argv, logs or evidence. This method works without a configured public origin. Turning off the MCP entry stops both methods.

### Use the connection

Query, body, cookies and implicit local authority do not authenticate MCP. Read the remote guide; use native tools or search and route by effect, describing tail operations when the exact contract is needed. Give each change a new UUID as `requestId`: in the input of a native tool, or beside `input` in `openkit_call`. The same `requestId` with the same input returns the first result. Under the shipped default Policy, mutating external MCP Actions (`action.call` with `origin: "mcp"`) ask the person in OpenKit for a separate confirmation by default for each call because OpenKit cannot undo effects on external servers (`action.describe` returns `requiresApproval: true`), while reads, Light App Actions, and Workers follow their own rules. Connection does not grant operation permission. Every message is checked again, so a revoked or expired Token gets HTTP 401 from the next message on, also in a client that is already connected. Lost Workspace access returns `workspace_access_denied` as the result of the tool. The endpoint takes POST only; it answers another method with HTTP 405.

The bundled administrator CLI uses public NanoCore contracts and is not a separate package. It does not start NanoCore, manage host services or expose private deployment state. A currently usable administrator bearer remains subject to read-only, expiry, revocation, per-effect approvals and model-delivery restrictions. Keep its endpoint store separate from issued named credentials. Replace the complete operations package on version mismatch; there is no compatibility alias.

### Codex Remote MCP Example

For an external Codex client, use this Streamable HTTP example in its `config.toml`, replacing the example origin with the deployment's configured HTTPS public origin:

```toml
[mcp_servers.openkit]
url = "https://openkit.example.com/mcp"
bearer_token_env_var = "OPENKIT_NANOCORE_TOKEN"
```

The example contains only an environment-variable name, never a Token value. First arrange an administrator-issued Token through the existing supported delivery procedure and keep persistent credentials in supported protected storage, preferring a secret-safe OS credential writer or the permitted encrypted fallback. Use this example only when an existing protected launch mechanism can supply `OPENKIT_NANOCORE_TOKEN` to the Codex process as an explicitly selected ephemeral override. Codex does not automatically read or transfer the administrator CLI's endpoint or named credential slots. If that delivery prerequisite is unavailable, report it as unmet; do not copy secrets into TOML, shell arguments, prompts, logs or Artifacts.

Where supported, configure per-tool rules to allow selected read-only tools and ask on mutations. A client prompt grants no server authority. An administrator-issued Token acts as its owner, with authority limited by its scope, current usability and applicable permissions. NanoCore's Sandbox checks, effect-specific approvals and exact server-side human decisions remain required; a client prompt or its absence cannot substitute for them. Goal delegation or board change approval does not authorize publication.

## Establish the connection

1. Confirm that the host can load this operations Skill, execute its bundled script, provide Node.js 24 or 26, and protect local credentials and environment state.
2. Resolve `scripts/openkit` relative to the installed Skill directory.
3. Set `OPENKIT_NANOCORE_URL` only when the process must use an explicit local or remote NanoCore endpoint.
4. Run `scripts/openkit doctor` before invoking product operations. Read service availability, product-work readiness, update readiness and maintenance safety separately. Inspect execution-host observation age; this stored readiness is not a live probe, and `freshEmpty` does not prove deployment-wide idleness.
5. Report endpoint reachability, authentication availability, NanoCore readiness, and contract compatibility without exposing sensitive values.

Use the same public interface for local and remote NanoCore endpoints. Do not assume that a local endpoint authorizes unauthenticated access; follow the result returned by `doctor`.

Read `skillCompatibility` for the interface and protocol versions and the compatibility result. A matching protocol can carry named limits for unavailable operational reads. A protocol mismatch returns `incompatible_contract` with this result in the error details. Read `nanocore.appUpdateAvailability` for the update configuration visible to the selected credential. A configured result still requires preparation for the exact candidate. `runningRelease`, `latestRelease`, and `newerReleaseAvailable` compare the running App with the published stable release. The public release lookup sends no App credential. A null availability value means the comparison could not be made.

## Connect With A Named Workspace Token

Use this procedure for a scoped member connection through the bundled CLI. It requires Node.js 24 or 26, the complete operations package, and the named Token already stored for the exact endpoint in the caller's protected local store. A delegated operator issues it with `token.create` and an explicit `destination`. Issuance must occur in the intended authorized local credential context. A slot on another machine or under another operating-system user is not available here. Do not copy encrypted files between users or expose the secret to transfer it.

1. Set `OPENKIT_NANOCORE_URL` to the exact endpoint used for issuance. Remote connections require HTTPS.
2. Clear any `OPENKIT_NANOCORE_TOKEN` override from this process. A named selector and a non-empty override conflict.
3. Check the `token.create` result with the issuer. In the record under `data`, verify the member (`ownerUserId`), scope (`scope`) and Workspace IDs (`workspaceIds`). Stop if any value is unexpected or cannot be verified.
4. List the Workspaces visible to the Token. Replace `member` with the `destination` used at issuance.

```sh
printf '%s' '{}' | scripts/openkit ops call workspace.list --input - --credential member
```

5. Check the Workspace IDs in `data.items[].workspace.id`. Stop if an intended Workspace is missing or an unexpected Workspace appears.
6. Discover the next operation with `ops search` and `ops describe`. These local commands need no selector.
7. Submit the described JSON through stdin and append the same `--credential member` to every authenticated member call.

For service diagnostics, use `scripts/openkit doctor --credential member`. Doctor can report unknown administrator-only readiness fields for a member. Listing Workspaces confirms which ones are visible. It does not verify the Token owner or permission to write.

The selector reads only the exact endpoint/name slot. Missing, unreadable or unsafe storage returns `credential_unavailable` before network contact. Invalid or reserved names fail locally. A revoked, expired or insufficiently scoped Token produces the server's refusal. Do not remove the selector or substitute the administrator credential to bypass it. Ask the administrator to inspect Token inventory and explicitly reissue or rotate when appropriate. Local selection neither changes the endpoint administrator slot nor persists as a default.

This CLI procedure needs no raw-token export or client launcher. When neither browser sign-in nor protected header delivery is available in a client, use this explicit CLI path for the authorized bounded member operation. Do not claim that a CLI connection configured the MCP client.

## Handle credentials safely

Store persistent bearer credentials through the endpoint-keyed credential operation and supported local credential store. Use `OPENKIT_NANOCORE_TOKEN` only as an explicit ephemeral automation override.

Pass bootstrap codes, tokens, and other secret inputs through stdin or a platform credential mechanism. Never pass them as arguments, print them, quote them in conversation, or persist them in artifacts, evidence, knowledge, or logs.

Use `ops search` with terms such as `credential`, `bootstrap`, or `connection`, then use `ops describe` before calling the selected operation. The server owner can use a Web session or the original bootstrap credential to call `token.set-delegation` with the existing administrator credential ID in `tokenId` and `enabled: true`. Set `enabled: false` to withdraw the grant. A delegated operator can call `token.create` with an explicit non-reserved local `destination` such as `automation` for a `user`, `workspace` or `workspace-readonly` credential. The CLI stores the issued secret in that slot and returns redacted metadata. Only a human administrator can issue administrator credentials or rotate credentials. Remote MCP refuses every administrator credential.

For a coordinator that needs to follow one User’s current access, issue a separate credential with `scope` set to `user`, `forMcpClient` set to `true`, the exact `ownerUserId`, a future `expiresAt` and a dedicated `destination`. Omit Workspace IDs. Confirm the destination belongs to the intended client before issuing. A named CLI slot alone does not configure an external client. Use the client's protected credential integration or stop if none is available.

Before switching product work, verify the intended User and `user` scope in the issuance metadata. Use the new connection on `/mcp` to read an intended Workspace with `workspace.read`. Confirm that the Server Audit has a `remote-mcp.request` record for `operation:workspace.read` that names the integration and the expected responsible User. Check that `diagnostics.app` refuses deployment access. A connection with `user` scope is an integration, so the Personal Assistant does not answer it; for `conversation.submit` issue a `workspace` Token. Keep the operator credential separate. Revoking its issuer also invalidates the coordinator credential.

First-owner bootstrap requires a display name, email, and password as well as the one-time bootstrap code. Submit these through the discovered bootstrap operation using stdin. Successful consumption creates the same owner's Browser login credential and stores the returned administrator Token securely; use that email and password to sign in to the Web UI. Never repeat bootstrap on an initialized deployment.

Treat a secure-storage preflight failure as a setup blocker. If bootstrap consumption reports that credential storage failed, do not ask the CLI to reveal the consumed token; report the typed failure and require a new explicit setup decision.

## Diagnose failures

Interpret CLI exit statuses consistently:

- Treat `0` as a successful command envelope.
- Treat `2` as a local usage, input, or schema error and correct the request locally.
- Treat `3` as a connection or authentication failure and rerun `doctor` after correcting endpoint or credential state.
- Treat `4` as a typed NanoCore rejection and follow its redacted error code and details.
- Treat `1` as an unexpected CLI failure and preserve only redacted diagnostics.

When `doctor` reports a capability or contract incompatibility, update the complete operations Skill artifact or connect to a matching NanoCore deployment. Do not add a compatibility alias or bypass the check.

Named slots are distinct per endpoint and name. Names contain 1–64 lowercase letters, digits, underscores or hyphens, start with a letter, and cannot be `admin`, `endpoint`, `default`, `current` or start with the token prefix. Reusing a name replaces only that named credential. Named writes prefer a safe keychain writer and otherwise use the warned encrypted fallback. Reads honor the persisted backend selection; they never revive older credentials when a backend returns. Remove one local slot at the configured endpoint with `scripts/openkit ops call credential.delete --input -` and stdin `{"destination":"<name>"}`; omit `destination` only when deleting the endpoint administration credential. Local slot deletion prevents rediscovery even if unavailable keychain cleanup leaves an orphan, and does not revoke the server token. Named storage does not change subsequent CLI authentication unless that invocation explicitly selects the name with `--credential <name>`. A preflight storage failure prevents issuance. A storage failure after issuance requires token inventory inspection and a new explicit recovery decision; never ask to print the one-time secret or blindly retry.

Use `workspace.dashboard` for eligible work and counts, `thread.dashboard` for one eligible Thread, and `app.search` with `query` for product content search. `app.search` matches all whitespace-separated words in any order and quoted whole-word phrases, caps results at 50 hits per kind and Workspace (reporting `truncated: true` when more matches or scanned rows remain), and refuses queries exceeding 256 characters or 32 terms with `invalid_request`. These differ from `ops search`, which discovers operation metadata. An ordinary caller needs current Workspace membership. A currently usable administrator credential is eligible for another user's private Threads under the administrator eligibility rule in [Core Permissions](https://github.com/lingkaix/openkit/blob/main/docs/core/policy.md#administrator-eligibility). `thread.create` defaults to private; create formal Task/Goal work with explicit `visibility: workspace` and admitted inputs. These reads do not implement conversation sharing or private-to-shared handoff.

## Operational Notes

- Keep NanoCore as the source of truth for Goal Mode, Action Center, Artifacts, Workspace changes, reviews, and durable evidence.
- Keep stock OpenShell private to the NanoHost Runtime Epoch.
- Do not expose generic shell execution through remote MCP or the administrator CLI, App API, or Web UI.
- Treat Vault bootstrap material, NanoCore tokens, NanoHost transport credentials, and provider keys as secrets.
- Use the product App API and retained redacted RuntimeEvidence for diagnosis rather than direct table scans.
