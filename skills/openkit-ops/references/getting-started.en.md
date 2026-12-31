---
status: Accepted
---
# Getting Started With OpenKit

This procedure requires an authorized, [supported host](#supported-hosts), persistent storage and a selected release or source revision. NanoHost additionally needs the supported OpenShell runtime. Confirm OS, architecture, available disk and current service bindings before installation. For a small team, start with at least 2 available logical CPU cores, 8 GiB of available memory and 30 GiB of available persistent storage. This is experience, not an admission limit. Image builds and caches can need more.

## Supported Hosts

| What you run | Supported host |
| --- | --- |
| The published App image | Linux on `amd64` or `arm64` with Docker Engine. Podman, Docker Desktop on macOS and other engines are not qualified. |
| The packaged NanoHost | Linux on `amd64` or `arm64` with systemd and Docker. `./install.sh --check-host` of the archive checks the exact requirements. There is no Podman support and no native macOS NanoHost. |
| NanoCore from a source checkout | Linux or macOS on x86_64 or arm64, with Git 2.45 or newer on `PATH`. On macOS, Workers need a separate Linux host with a NanoHost. |

A host outside this table has no fallback: an engine or an architecture is supported only after the project has qualified it.

## Choose The Installation

For an existing deployment, inspect it and use the operations reference. For maintenance, we recommend an external Agent with this `openkit-ops` Skill and your authorized host tools; name the deployment, exact target release and permitted interruption. Ask it to follow [installed NanoHost release replacement](nanocore-operations.en.md#replace-an-installed-nanohost-release) when upgrading the execution host, separately from App updates. Do not replay first-run setup, replace its Vault key or create a second process on its writable Data Root.

For a release installation, follow [Install From Published Assets](#install-from-published-assets) below. Retain the exact App digest, source identity and matching asset checksums. A package or image download alone is not a working installation.

## Upgrade From 0.1.x Or A Release Candidate By Fresh Installation

A 0.1.x installation, or a v0.2.0 release candidate up to rc.8, does not upgrade in place to this release. Install this release as a fresh installation with an empty Data Root: follow [Install From Published Assets](#install-from-published-assets). Nothing from the earlier Data Root is converted automatically, so keep it until you no longer need its content; for what can be carried over from RC8 and how, follow [From RC8 to RC9](nanocore-operations.en.md#from-rc8-to-rc9). If the address does not answer after the start, read the last lines of `docker logs <container>`.

## Install From Published Assets

This path uses a published App image, matching NanoHost archive and operations package. It uses no source checkout, repository build command or fixture teardown. The example places NanoCore's App container and the installed NanoHost on one supported Linux host. Existing installations use the maintenance procedure instead; stop if the selected data, container, service or credential destinations already belong to another installation.

### Select And Verify One Release

1. Select one exact published tag. Read its public release page and retain its source commit, App digest, Worker image digest and platform. Do not use `latest`, a local image, a source archive or an unpublished candidate as the installation artifact.
2. Map `x86_64` to `amd64`, or `aarch64` to `arm64`. Acquire `openkit-ops-skill-<tag>.tar.gz`, `openkit-nanohost-<tag>-linux-<arch>.tar.gz`, and `SHA256SUMS` from that same release. Use the browser download links or, from a new private working directory, these GitHub CLI commands after replacing the placeholders:

```bash
OPENKIT_RELEASE_TAG='<exact-published-tag>'
OPENKIT_RELEASE_ARCH='<amd64-or-arm64>'
gh release download "$OPENKIT_RELEASE_TAG" --repo lingkaix/openkit \
  --pattern "openkit-ops-skill-$OPENKIT_RELEASE_TAG.tar.gz" \
  --pattern "openkit-nanohost-$OPENKIT_RELEASE_TAG-linux-$OPENKIT_RELEASE_ARCH.tar.gz" \
  --pattern SHA256SUMS
test -f "openkit-ops-skill-$OPENKIT_RELEASE_TAG.tar.gz"
test -f "openkit-nanohost-$OPENKIT_RELEASE_TAG-linux-$OPENKIT_RELEASE_ARCH.tar.gz"
sha256sum --check --ignore-missing SHA256SUMS
```

3. Verify `SHA256SUMS` itself against the digest in the selected release's publication evidence. Extract the two verified archives into that private directory. Keep their top-level directories, the original `openkit-nanohost-<tag>-linux-<arch>.tar.gz` archive beside its extracted directory, and the archive checksums. The NanoHost `MANIFEST.json` must match the selected tag, source commit and architecture; its own checksum file verifies the extracted payload. A mismatch stops installation.
4. Load `skills/openkit-ops/SKILL.md` from inside the extracted operations archive. Its administrator executable is `skills/openkit-ops/scripts/openkit` relative to the archive root. Provide Node.js 24 or 26, then run local `ops search diagnostics`, `ops describe bootstrap.consume`, and `ops describe nanohost.enroll`. These commands need no running deployment. Stop on a loader, dependency or schema failure before dependent setup effects. Use only discovery forms supported by that exact package; local help availability depends on its release.

### Check The Host And Reserve Persistent Inputs

Use the NanoHost archive's bundled host profile and installer. Keep the verified `openkit-nanohost-<tag>-linux-<arch>.tar.gz` archive in the parent directory beside its extracted folder: the checker verifies the extracted files against that adjacent archive and reports `archive-missing` on stderr with `hardVerdict: "cannot-check"` if it is missing. From its extracted directory, run `./install.sh --check-host` with the privileges its static checks require. Accept only a fresh `requirements-met` result bound to this archive, profile, machine and observation. `requirements-unmet`, `cannot-check` or stale evidence stops installation. Provision missing prerequisites only under separate operator authorization and rerun the complete check. This result does not prove an installation or a ready runtime.

Reserve one fresh persistent Data Root and its protected sibling backup directory with the `.backups` suffix. Reserve one protected App-secret directory, one protected NanoHost credential directory, and unused App/private-transport ports. Confirm the selected host has no conflicting NanoHost service or installation. Preserve existing bytes; do not clear directories to make a first-install check pass. NanoHost additionally needs the profile's Docker, systemd, namespace, network and OpenShell prerequisites. The archive supplies its target-matched Gateway; an arbitrary separately installed OpenShell CLI does not replace it.

Through protected operator input, create the server authentication secret and an exact 32-byte `0600` Vault key outside the Data Root. Create only absent files and keep the Vault key for this deployment. Prepare a certificate and private key for the exact NanoHost rendezvous name or address, plus the matching trusted public CA when platform roots do not trust it. Never print secret bytes, place them in command arguments or use TLS verification overrides.

### Configure And Start The Published App

Write the fresh Data Root's `config/boot.jsonc` using the Boot fields in [configuration](nanocore-data-root-config.en.md). Select server mode, the Vault key path, and the NanoHost listener. Do not write `config/server.jsonc` on that fresh root. A Data Root that still has `config/server.jsonc` is an earlier-release root and is refused unchanged. Boot cannot hold the public origin, CORS origins, sign-up, or `defaults.defaultAgentId`. Publish the exact public origin after the first start and before Web first login. A fresh server still uses shipped default Agent `agent_pi` wherever no Workspace or personal choice names one. The App process stays on container loopback; Caddy serves Web and public APIs. Configure the separate native HTTP/2 listener, not a route through Caddy.

For a co-located Docker bridge deployment, use this non-secret connection layout. Replace identity placeholders with values admitted by the selected release. The port numbers are examples and must be checked for conflicts.

| Input | Example and required relationship |
| --- | --- |
| App bind | Container `127.0.0.1:4317`; published Caddy `127.0.0.1:18080` maps to container `8080`. |
| Public origin | `http://127.0.0.1:18080` for this host-local example. Remote access requires the separately configured exact HTTPS origin and normal certificate validation. |
| `nanohost.bind` | `{ "host": "0.0.0.0", "port": 18443 }` inside the container; Docker publishes it on host loopback only. |
| `nanohost.rendezvousUrl` | `https://127.0.0.1:18443`; the certificate must be valid for that address. A non-loopback container bind requires TLS even with a host-loopback port mapping. |
| `nanohost.identityId`, `nanohost.credentialRef` | The execution-host identity and its non-secret credential reference. Omit `nanohost.deploymentId` on a fresh install. The first App start creates the deployment ID in `DATA_ROOT/server/layout.json`. |
| `nanohost.credentialSlots.A` and `.B` | Four distinct absolute `secretPath`/`companionPath` entries under the container's dedicated credential-directory mount. All four files start absent. The host directory is root/service-owned and not group/other writable; secret files are created as `0600`. |
| Vault and TLS files | Container paths under a read-only App-secret mount; set `vault.encryptedFile.keyFilePath`, `OPENKIT_TLS_CERT_FILE`, and `OPENKIT_TLS_KEY_FILE` to their exact files. |

The protected App environment file contains `BETTER_AUTH_SECRET` and the non-secret TLS file references. It contains no NanoHost transport Token. Mount only the declared persistent and protected inputs; do not mount the host Docker socket into NanoCore. Use the published `app` repository and digest from the selected release in this command:

```bash
OPENKIT_APP_REFERENCE='<published-app-repository>@sha256:<published-index-digest>'
OPENKIT_INSTALL_CONTAINER='<explicit-new-container-name>'
docker pull "$OPENKIT_APP_REFERENCE"
docker run --detach --name "$OPENKIT_INSTALL_CONTAINER" --restart unless-stopped \
  --network bridge --runtime runc \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
  --publish 127.0.0.1:18080:8080 \
  --publish 127.0.0.1:18443:18443 \
  --env OPENKIT_CORE_MODE=server \
  --env OPENKIT_BIND_HOST=127.0.0.1 \
  --env-file /absolute/protected/app.env \
  --mount type=bind,src=/absolute/fresh-data-root,dst=/data/openkit \
  --mount type=bind,src=/absolute/fresh-data-root.backups,dst=/data/openkit.backups \
  --mount type=bind,src=/absolute/protected/app-secrets,dst=/run/openkit-secrets,readonly \
  --mount type=bind,src=/absolute/protected/nanohost-slots,dst=/run/openkit-enrollment \
  "$OPENKIT_APP_REFERENCE"
```

Replace every path before execution. The Boot `nanohost` slot paths must resolve through the last mount to the exact host credential files selected below. That mount is writable only for the existing exclusive enrollment/rotation sink; it is not Worker storage. Keep the App and native HTTP/2 ports distinct. Observe public health and fresh Web navigation, but do not report Worker readiness yet.

### Establish Administrator Access And Enroll NanoHost

On a fresh server-mode Data Root whose standing configuration is stored in SQLite without `server.publicBaseUrl`, stop the App container after first initialization (when `DATA_ROOT/server/files/auth/bootstrap-token.txt` exists and no administrator exists yet) and set the exact browser origin through `openkit-operator`, then start the App container again:

```bash
docker run --rm --entrypoint openkit-operator \
  -e OPENKIT_CORE_MODE=server \
  --mount type=bind,src=/absolute/fresh-data-root,dst=/data/openkit \
  "$OPENKIT_APP_REFERENCE" \
  bootstrap set-browser-origin \
  --data-root /data/openkit \
  --origin http://127.0.0.1:18080
```

Pass the selected external port in `--origin`. This example uses `http://127.0.0.1:18080`. Pass `-e OPENKIT_CORE_MODE=server` when the Data Root has no `config/boot.jsonc` (when `config/boot.jsonc` declares `mode: "server"`, no environment override is required; local-mode and unknown-mode roots refuse). Supply one exact `http://` or `https://` origin with no wildcard, path, query, fragment, or credentials (for remote access, use the exact HTTPS origin). You may run this command again to correct the origin while no administrator exists; each change records an initialization Audit and a `server.runtime/default` revision. Once the first administrator exists, this command refuses and origin changes use the normal administrator configuration flow. Do not put the origin into Boot, and do not weaken the browser origin check.

Set `OPENKIT_NANOCORE_URL` to the exact selected public origin before any networked CLI operation; this example uses `http://127.0.0.1:18080`. Establish the package's supported endpoint credential store, using a working OS secret-store writer or its explicitly permitted encrypted fallback. Credential-store preflight must pass before consuming bootstrap; unavailable storage stops this step.

Create the first owner through the released CLI's secret-safe `bootstrap.consume` operation, or through Web after the exact origin exists. In Web, open Account access, choose **Use bootstrap token**, supply the owner identity, password, and one-time bootstrap credential, then copy the one-time administrator token before signing in. If that token value is lost before it is stored, it cannot be read again: sign in with the owner identity and password, open the Credentials page of the account, and use **Rotate** on that token — the replacement value is shown once for copying, and the lost value stops working immediately unless an overlap of up to one day is chosen for it. The first server start writes the one-time bootstrap credential to `DATA_ROOT/server/files/auth/bootstrap-token.txt`, readable only by the file owner (mode 0600), and logs that path once at startup, never the value. The credential is valid for 24 hours from its issuance, and a successful consume empties the file; the value cannot be recovered from NanoCore. While no person exists, the next server start after an expiry writes a new credential to the same file and logs the path again; a start before the expiry writes and logs nothing. Ordinary sign-up remains disabled. The CLI path supplies the same identity and password through protected user input, does not show the bootstrap credential to the Agent, and stores the resulting administrator credential for that exact endpoint. Verify administrator access through a public read; never replay bootstrap after the first owner exists. [Deployment modes](nanocore-deployment-modes.en.md#administrator-cli-and-remote-mcp-access) owns connection and credential use.

From the verified NanoHost archive directory, run the installer's no-write `./install.sh --check`. Stop on destination conflict. With installation authorized and its current host check passed, run `sudo ./install.sh`. Require its complete installation result; a partial result retains its existing bounded inspection/retry rules. Installation places the binary, stock Gateway and service unit. It does not configure, enroll or start NanoHost and does not establish readiness.

Create the root-owned `/etc/openkit/nanohost.env` with only the accepted non-secret session inputs:

- `OPENKIT_NANOHOST_IDENTITY_ID`: the exact `nanohost.identityId` from `config/boot.jsonc`.
- `OPENKIT_NANOHOST_DEPLOYMENT_ID`: the exact `deploymentId` from `DATA_ROOT/server/layout.json` after the first App start. The execution host needs this value to select its credential slot before connecting.
- `OPENKIT_NANOHOST_NANOCORE_RENDEZVOUS_URL`: the exact native HTTP/2 HTTPS origin above.
- `OPENKIT_NANOHOST_TOKEN_SLOT_A_SECRET_FILE`, `OPENKIT_NANOHOST_TOKEN_SLOT_A_COMPANION_FILE`, `OPENKIT_NANOHOST_TOKEN_SLOT_B_SECRET_FILE`, and `OPENKIT_NANOHOST_TOKEN_SLOT_B_COMPANION_FILE`: the four host paths corresponding to the App's configured sink mount.
- `OPENKIT_NANOHOST_NANOCORE_CA_FILE`: the trusted public CA file only when required; omission uses platform roots.

Enroll the Host as the signed-in administrator. The ordinary way is the Hosts page in Settings: open **Enroll a Host**, enter the `nanohost.identityId` from `config/boot.jsonc` as the Host id, choose slot A and the expiry, and confirm. The other way is the authenticated administrator CLI with the administrator access token of this endpoint in its credential store: describe and call `nanohost.enroll` with `hostId` equal to `nanohost.identityId` in `config/boot.jsonc`, first `targetSlot: "A"`, and the explicitly chosen future expiry. NanoCore returns the Data Root deployment ID and redacted delivery metadata after it proves exclusive creation of the absent secret and companion files. If `hostId` does not match `nanohost.identityId`, enrollment returns HTTP 409 `nanohost_host_mismatch` before reading or changing any Host state. If Boot declares a different `nanohost.deploymentId`, enrollment returns HTTP 409 `nanohost_deployment_id_mismatch` before creating any enrollment state. Correct the configuration against the Data Root marker, then restart the App before enrollment. Do not copy a raw Token into environment, shell, output or a document. An ambiguous or failed sink remains a refusal; inspect it without overwriting another attempt's files.

Only after enrollment succeeds, run `sudo systemctl daemon-reload` and `sudo systemctl start openkit-nanohost.service`. Read `nanohost.runtime-target` for the exact identity/deployment and require current ready, predecessor-fenced and fresh-empty observations. Missing Worker images do not block substrate readiness; the stock Supervisor registry/bootstrap dependency of [Deployment modes](nanocore-deployment-modes.en.md#nanohost-runtime) still applies. A service process, installed binary or earlier static host check is insufficient.

The shipped `openkit-nanohost.service` has no `[Install]` section on purpose. The installer places files before configuration and enrollment exist, and [Stop, Replace, And Verify](nanocore-operations.en.md#stop-replace-and-verify) relies on no default boot activation so a host reboot during replacement or recovery cannot start NanoHost on a partial file set. Because of that, NanoHost does not start automatically after a host restart. If you want a configured and enrolled production host to start NanoHost on boot without editing the installed unit file, add a target dependency with `sudo systemctl add-wants multi-user.target openkit-nanohost.service` and confirm it with `sudo systemctl is-enabled openkit-nanohost.service` (which reports `enabled`). To remove that boot link while leaving the unit file intact, run `sudo systemctl disable openkit-nanohost.service` (the long note from `systemctl` that the unit has no installation configuration is expected). If you enable boot start, prevent boot activation again before any release replacement or recovery as required by [Stop, Replace, And Verify](nanocore-operations.en.md#stop-replace-and-verify) step 2, and restore it only after the complete target set is verified.

### Connect Your First Working Model

A freshly bootstrapped server starts with official provider profiles and no connected API keys or subscriptions. OpenKit ships and recommends no free model. Follow these steps as the administrator (or with your administrator agent inspecting non-secret state while you enter credentials in Web; keep API keys and login credentials in the person's hands and never paste them into chat or shell arguments):

1. Open **Settings → Models and providers** or use `config.list` in the Server scope to see the supplied Providers. Read `gateway/default` with `config.read` to find the default logical model. The shipped tiers are `pro`, `core`, `flash` and `lite`.
2. Connect either an official API-key provider or a supported subscription:
   - **API-key provider (OpenAI, Anthropic, Google, xAI, or OpenRouter):** Open that provider card in **Settings → Models and providers**, enter the API key directly in Web, and choose **Save or Replace API key**. If the provider already has a Vault reference, Web updates that key through `vault.provider-api-key-set`. If the provider has no key reference yet (saved with `credentialSource.kind: "none"`), Web assigns a fresh Vault reference and stores the key atomically through `config.apply` without changing models or routes. If that provider's Vault reference was previously removed, Core refuses to reactivate it; remove the provider and create it again with a new key (reusing the same provider ID is supported). If the reference changed, reload the provider and check the new configuration before entering a key again.
   - **Administrator CLI** — Read the Server's `provider/<id>` with `config.read`. If the provider already has a `vault-key` reference, use the exact `credentialSource.secretRef` as `expectedSecretRef` and pass it with `providerId` and `apiKey` to `vault.provider-api-key-set` through standard input, keeping the same reference when retrying an uncertain save; on `provider_api_key_reference_changed`, read the Provider again and confirm the intended item before making a new request. If the provider has no key reference yet (absent, previously removed, or an API-key kind with `credentialSource.kind: "none"`), keep its other fields unchanged, set `credentialSource` to `{ "kind": "vault-key", "secretRef": "vault://<new-id>" }`, validate with `config.validate`, and pass the reviewed `expectedReadSet` and `initialProviderApiKey` to `config.apply` through standard input, keeping the same `requestId` on retry.
   - **Subscription provider (OpenAI Codex or xAI):** Open **Add subscription Provider** in **Settings → Models and providers**, then choose your provider. In **Setup Provider id**, enter an unused ID, for example `openai_codex` for OpenAI Codex or `xai-sub` for xAI. The built-in xAI API-key profile already uses `xai`. Enter an account slot (for example `primary`) and fill **Setup models** with exact comma-separated native model IDs that cover the Assistant's default `core` tier (for OpenAI Codex, use the subscription's native IDs, such as `openai-codex/gpt-6.3-astra`, `openai-codex/gpt-6.2-sol`, `openai-codex/gpt-6.1-terra` and `openai-codex/gpt-6-luna`; for xAI, include `grok-4.7`). A fresh Data Root does not install the Codex subscription template. `apps/nanocore/src/config/fresh-core-defaults.ts` leaves `openai-codex-subscription.provider.jsonc` out, and this screen is how an operator adds the profile. Complete the device login link shown after submitting; device login alone does not activate the new provider profile.
3. If you changed Provider or Gateway settings, [validate and apply the change](nanocore-data-root-config.en.md#validation-and-editing). Finish any required subscription login and check availability in **Models and providers**.
4. Re-read `diagnostics.app` and confirm that the Assistant's selected default tier (`core` by default — not only a `flash` or `lite` route) reports an available route.
5. Select your Workspace in Web, open **Assistant**, and send one short message to confirm a real model reply.

### Where The Assistant Answers

A new installation needs no Policy before the Assistant answers. While nobody has written a Policy, three shipped defaults apply: `owner-direct` for the private Threads of a person, `workspace-members` for Threads that the whole Workspace sees, and `agent-initiated`, which opens nothing yet. An installation of an earlier release that never applied a Policy gets them too.

The first Policy that takes effect ends these defaults for good, whatever it is about. It keeps a default only when it contains the statement for it. A later empty Policy does not bring them back. A Policy that Core refused or could not save changes nothing.

To write the first Policy, open Settings → Administration. That private administration conversation uses `administration.conversation-submit`, and it answers under every Policy. There, `administration.configuration.read` with `targetFamily` `policy` and `targetId` `server` returns the stored `configuration`, its `expectedRevision` and, while the defaults apply, `shippedDefaults` with one ready statement for each default. Copy the statements that you want to keep into `changes.proposed`, together with your own, and propose with `administration.configuration.propose`. A kept statement names you as its author. It ends when you are no longer an administrator.

Select **Review configuration**. The page names the conversations in which OpenKit stops answering and those in which it goes on. Then select **Apply configuration**. Read the saved revision and `reload` separately: a new Policy is active only after `reload: "applied"`. Use the Policy review flow for subsequent changes.

HTTP 403 `context_permission_denied` with the message "The Policy of this server does not let the Assistant answer here." means that a Policy is active and has no statement for this kind of Thread. No Turn is allocated. An administrator can add the statement `context-preset.owner-direct` or `context-preset.workspace-members` in a reviewed Policy change. HTTP 503 `policy_admission_unavailable` can mean that Core stopped while it applied the first Policy, so that it does not know whether the Policy took effect. The administration conversation still works, and the next Policy that is applied settles it.

### Server Knowledge Is Optional On A Fresh Installation

A fresh installation has no Server notebook, and nothing depends on it. Workspace `knowledge.ask` answers from the Workspace notebook with Workspace citations. Create a Server notebook when there is information to share across Workspaces: [Inspect Server Knowledge maintenance](nanocore-operations.en.md#inspect-server-knowledge-maintenance).

### Prepare A Worker And Verify Useful Work

Configure a supported Provider, one sourced positive logical-model context limit and the selected Agent through the existing public configuration and credential owners. In Settings, review changes before saving. If another administrator changes a subscription account while you are editing it, use **Try again** to refresh the account after a revision conflict, then check the new values before confirming another edit. Bind the Agent’s runtime image to the selected release's published `worker-runtimes` digest. The extension base `worker-common` has no Worker runtime; a Docker image pulled into the host daemon is not proof that NanoHost's Image Store has it.

Follow [Prepare And Reuse A Worker Environment](nanocore-operations.en.md#prepare-and-reuse-a-worker-environment) for the exact registered Agent source/revision, immutable preparation candidate and separately authorized activation. Retain the 202 `worker-environment.prepare` handle, call `turn.read` on the original administration Thread, and read its `preparation` field. Review the resolved candidate before separate activation. Storage status is not the preparation result. Registry acquisition, logical-model dispatchability and runtime readiness remain separate checks. Do not seed a fixture, stage files into the private epoch or replace a failed readiness result with image presence.

Observe authenticated diagnostics, current NanoHost readiness and public retained records. Ask for one bounded real Worker task through Web or remote MCP, then inspect its terminal outcome and meaningful output. A normal bounded stop does not prove the requested objective. Keep Provider, NanoHost, Worker preparation and real-work results separate. Installation can be complete while runtime qualification remains blocked or incomplete.

### Optional App-Update Helper

The operations archive may include `scripts/docker/app-update-helper.py` outside its Skill subtree. Verify its release/checksum binding before the separately authorized [helper installation and restricted transport setup](nanocore-operations.en.md#restricted-host-helper). Configure only this exact deployment, protected host trust and the fixed command. If the payload is missing, unsupported or unverified, report App update unavailable and finish the basic installation without enabling it. Do not fetch an arbitrary helper, use a source build or invent host-update authority.

The Getting Started bridge deployment can use the helper with its existing Data Root, App-secret directory, enrollment directory, and two loopback ports. Use the [Getting Started bridge settings](nanocore-operations.en.md#getting-started-bridge-settings) to enable it on a new or existing published installation, including v0.1.0. The host needs Docker Buildx for digest inspection. Then follow [Update NanoCore And Web](nanocore-operations.en.md#update-nanocore-and-web) for each release whose shipped journals match the running App. A 0.1.x installation, or a v0.2.0 release candidate up to rc.8, still needs a fresh installation and is refused by the helper before any change; see [From RC8 to RC9](nanocore-operations.en.md#from-rc8-to-rc9).

Retain the installation and deciding non-secret evidence. A failed stage stops its dependent stage; unavailable observations remain unknown. Preserve the Data Root, Vault key, credentials, installed services and retained work. Neither this guide nor an unsuccessful first attempt grants teardown or reset authority.

## Install From Source

For a source installation, provide Git 2.45 or newer on `PATH` and explicitly acquire the source checkout and pinned toolchain before using repository commands:

```bash
git clone --filter=blob:none https://github.com/lingkaix/openkit.git openkit-source
cd openkit-source
git checkout --detach <full-commit>
bash scripts/repo-init.sh
```

The placeholder must be replaced with the selected full commit. Record `git rev-parse HEAD`; do not build an unreviewed moving branch by accident. From that acquired checkout, read `docs/toolchain.md` and `docs/cookbooks/docker-app.md`, then use their current App build/run commands. These source-build procedures intentionally require a checkout; installed-Skill host-only recovery does not.

For source-based initial NanoHost setup, separately establish the exact required Worker images, configured identity/deployment pair, safe credential delivery and readiness. Use the explicitly acquired source's `docs/cookbooks/nanohost-real-use-host.md` with the operator's actual target. Do not copy a repository test-host alias, invoke teardown on a persistent instance, or treat a NanoCore container as proof that Worker execution is ready.

## Establish Access And Configuration

Choose local mode only for an intended implicit local-user deployment. For shared or remote use, configure server mode, its exact public origin and protected authentication secret, then use the normal first-login/bootstrap flow. Browser sign-in or protected credential storage supplies access; never paste raw tokens into Agent context.

Use [configuration](nanocore-data-root-config.en.md) for separate Server, Workspace and User settings. The Assistant answers without a Policy; see [Where The Assistant Answers](#where-the-assistant-answers) before you write the first one. A fresh installation does not need a published Server notebook; see [Server Knowledge Is Optional On A Fresh Installation](#server-knowledge-is-optional-on-a-fresh-installation). Supply a Provider through its supported credential mechanism, one logical model and an Agent default. Every model needs a sourced or explicitly authored positive context limit; prices and other optional metadata need not be invented. Use the public Skill's discovery and configuration operations when the service is running.

## Verify Useful Work

Observe public health and authorized diagnostics, then verify Provider inference and NanoHost readiness independently. Create or select a Workspace, attach the requested source/data through supported product operations, and ask for one bounded real Worker task in Web or through the public Skill. Inspect the terminal task and meaningful output; a successful Assistant reply or HTTP request does not prove Worker execution. HTTP 403 `context_permission_denied` for an Assistant reply comes from the Policy of the server, not from a Worker.

If a prerequisite is unavailable, report that exact boundary and follow [operations](nanocore-operations.en.md). Preserve the running deployment and unrelated state. [Product use](using-openkit.en.md) explains ordinary work after installation.

## Human Review In The Web App

Select the intended Workspace and open Catalog to inspect a Skill candidate, promote or reject it, and select or pin its reviewed version. Light App definitions have separate import, exact-version pin and default selection actions in the same Catalog. Knowledge proposals are inspected and decided in Knowledge. Approve a captured sensitive action in Needs you only after reviewing that invocation.

For an existing Workspace MCP server, inspect its configured tool names in Catalog, edit the comma-separated field, then select Save configured tools. Worker calls to outside MCP tools ask a person by default unless an administrator recorded that exact tool definition as a read or authored an exact Policy write exception in Server Policy; see [Administer Server-shared MCP supply](nanocore-operations.en.md#administer-server-shared-mcp-supply). Saving configured tools in Catalog changes only that binding's tool allowlist, not Server-owned shared supply, read classifications, or Policy permission for a particular tool call. A failed save requires Refresh tools and inspection before another deliberate save. To review and turn on a declarative HTTP-OpenAPI outside system, open Settings, Administration, Outside systems or read [outside systems](outside-systems.en.md).

Open Settings, Diagnostics, then select the retained package snapshot for the Turn under review. Its detail shows the Thread, Turn, exact Skill digest and recorded selection source, including `pin` when the Workspace pin supplied that version. These are historical package selections; they do not show the current pin or prove native consumption. Unavailable lineage remains labeled unavailable. Human output choice uses the existing Artifact Review; this flow adds no Turn-draft Skill-version launch control.
