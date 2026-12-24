# App Image

This image packages NanoCore, Web UI assets, Caddy, migrations, and data templates behind one public HTTP port. The runtime sets `UV_THREADPOOL_SIZE=16` before Node starts, so native content preparation shares a bounded filesystem pool with Main. Direct source and private qualification launches set the same variable on their existing Node command before startup; this does not change file synchronization, native queue bounds or commit acknowledgements.

All build and runtime stages use the exact digest-pinned Node base declared for `app` in `containers/images.json`.

The runtime installs the official Caddy 2.11.9 release binary for amd64 or arm64, verified against a committed SHA-256 for each archive. The Bookworm package index still supplies Caddy 2.6.2, so Caddy follows its upstream release independently of that package. Other architectures fail the build.

Release and candidate builds pass `OPENKIT_RELEASE_TAG` and `OPENKIT_SOURCE_COMMIT`; an untagged App image build passes only its exact source commit. The runtime stage writes `/usr/local/lib/openkit/release-identity.json`, with a null release tag for an untagged source build. The local image script supplies a clean checkout commit or an explicit source input. An unlabelled dirty build or direct dev run without build inputs has unknown identity and never guesses from the package version or runtime environment. A build without either argument omits the file. The identity is not an image `ENV`: the App-update helper replays the previous container's `Config.Env`, which would otherwise keep the old identity after an update. NanoCore reads the file at startup. See [Container Image Packaging](legacy:docs/specs/20260708-container_image_packaging.md).

The local `scripts/docker/run-app.sh` seed helper authors an explicit 8,000-token compaction threshold for its default logical model. This is a context-management policy, not model capacity metadata; normal provider model/context admission still applies, and existing configuration files are preserved.

After readiness and Caddy startup, the entrypoint waits for either NanoCore or Caddy to exit, then exits nonzero and stops the surviving process through its EXIT trap. Tini therefore exits and the container restart policy can restart the App. The image healthcheck requires both the Web page and NanoCore `/api/health` through Caddy. Readiness, smoke and healthcheck use Node's bounded HTTP requests; the runtime does not install the curl CLI. The Caddy archive is fetched with Node and checked against its architecture-specific SHA-256.

The entrypoint probes NanoCore's loopback App HTTP/1.1 health endpoint before starting Caddy. Caddy uses that listener for public app routes, including exact `/mcp` before the Web catch-all, and does not publish or connect to the separate private NanoHost HTTP/2 listener.

An operator-defined container healthcheck overrides the image default. Replace any curl-based override with a Node check before updating to this curl-free image.

The public proxy rejects `/v1` and `/v1/*`, bare `/api` and `/internal`, and unsupported `/mcp/*` children with HTTP 404 JSON. Existing App API and exact MCP routes keep their upstream routing. The accepted #209 reachability ruling keeps the Gateway outside the public App origin. The Web fallback serves only GET and HEAD. Other methods receive HTTP 405 JSON with `Allow: GET, HEAD`. The App image smoke checks these responses, query strings, and the Web fallback through packaged Caddy.

The root `Caddyfile` owns one shared `nanocore_transport` snippet for all NanoCore proxies, including SSE and remote MCP. Its upstream idle keep-alive is 4 seconds. NanoCore's shared App HTTP/HTTPS server options advertise 300 seconds and add a 60-second socket buffer, closing idle sockets after 360 seconds on pinned Node 26.13.1. The 356-second margin lets Caddy reuse a socket even when a main-thread stall delays NanoCore reading the request; a stall exceeding the margin can still cause a reset. The five-minute advertised window also covers Chromium's direct Web socket reuse, while the buffer preserves at least one minute beyond clients following that hint. These idle settings do not limit active requests or SSE streams; header receipt remains 60 seconds and full request receipt remains 300 seconds. The separate private HTTP/2 listener has no idle-close timer. Run `node --test tests/app-image-entrypoint.test.mjs` for the configured timeout-ordering and routing regressions; the entrypoint lifecycle cases require Bash with `wait -n` support.

`scripts/docker/smoke-image.sh app` checks the target-native Retrieval Kernel CLI, MCP and local service, embedded Chinese/Japanese dictionaries, byte-range isolation, source-free scope revocation and Linux process limits. MCP uses the canonical `retrieval_search` Tool name; the native CLI command and local service operation remain `search`. It also checks packaged tools, including `flock` for the process-lifetime data-root lock, and recovery commands, then starts the ordinary entrypoint with a disposable Data Root. It requires public `/api/health` within 60 seconds and checks the SPA root before stopping the server and removing its temporary data. This exercises schema conversion using the production dependency layout created by `pnpm deploy`.

Workspace Zod 4 dependencies pin 4.6.5 exactly so legacy deploy cannot resolve a newer shared schema implementation than NanoCore's locked JSON Schema converter. The separate root A2UI overrides retain Zod 3.25.76 for those packages.

The runtime image exposes the compiled stopped-server administrator recovery command as `/usr/local/bin/openkit-operator` and the stopped-server data-root restore command as `/usr/local/bin/openkit-restore`. Recovery acquires the ordinary NanoCore data-root lock and refuses a live deployment. Restore reuses the existing restore helper, refuses when `server/runtime/nanocore.lock` is present, and does not start NanoCore. The image entrypoint does not invoke either command.

Live `backup.create` writes `/data/openkit.backups/<backupId>`, a sibling of the Data Root, not a directory inside the `/data/openkit` mount. Persist that sibling on the host (`<data-root>.backups`) with the running App.

Restore replaces the target Data Root with `rename`, so the target must be a **child** of a writable directory on one filesystem. Do not bind the host Data Root itself at `/data/openkit`: that path is a mountpoint and rename fails with `EBUSY`. Mount a dedicated host parent at `/restore` and restore its child. Mount the retained backup subtree read-only at `/backup`. Staging defaults to `<data-root>.restore-staging` beside that child, so the parent must be writable.

```bash
docker run --rm --entrypoint openkit-restore \
  --mount type=bind,src=/absolute/path/to/restore-parent,dst=/restore \
  --mount type=bind,src=/absolute/path/to/openkit.backups/<backupId>,dst=/backup,readonly \
  openkit/app:<exact-version> \
  --backup-root /backup \
  --data-root /restore/data
```

The optional App-update transport uses the image's OpenSSH client to invoke a separately installed host helper. `scripts/docker/app-update-helper.py` runs on the selected Linux/systemd/Docker host, outside the App being replaced; its protected configuration defaults to `/etc/openkit/app-update/helper.json`. Its stdin admits only prepare/start/status, while its supervised job preserves the deployment bindings and records observed replacement or recovery. The image carries neither the helper's host privileges nor its private SSH identity. Installation and real-host acceptance are separate from image build and unit checks; see `legacy:docs/specs/20260910-app_update_delivery.md` and the `openkit-ops` operations reference. The helper supports only published-release digest pulls. It retains `sourceRepository` for release-tag attribution and requires the current default of 3 GiB free on Docker's data-root filesystem and the receipt filesystem before pulling.

For a deployment with an existing read/write repository bind at `/srv/repos`, the protected host helper configuration sets `repositoryDirectory` to that exact host directory. The helper preserves this configured bind during replacement; it rejects an undeclared, missing or different repository bind. Without that setting, the existing deployment shape is unchanged. Public update requests cannot supply mount paths.

Run `python3 scripts/docker/app-update-helper.test.py -v` from the repository root for the deterministic helper checks, including real Git tag resolution and validation against the public receipt schema. These checks do not establish live deployment success.

NanoCore uses Node's detached process groups and a private supervisor IPC channel to terminate MCP stdio servers and credential-bearing descendants, including when NanoCore exits unexpectedly.

The manual CI `smoke` gate builds this image and runs the operator against disposable data and credential bind mounts without starting NanoCore or Caddy. After a local image build, the same opt-in host check is `OPENKIT_TEST_APP_IMAGE_RECOVERY=1 pnpm run test:app-image-admin-recovery`; never point it at an active or persistent deployment.

It does not own worker agent runtimes. Worker execution belongs in `containers/worker-*` images.

The retrieval build stage supplies the target-native Rust executable for Linux amd64 or arm64. It uses one Cargo job to bound compilation concurrency. It verifies the vendored mecab-ipadic 2.7.0-20250920 archive before compiling embedded tokenizers, then copies the executable to `/usr/local/bin/retrieval-kernel` and the complete available dependency notices, exact SPDX metadata, and upstream notice provenance to `/usr/local/share/licenses/retrieval-kernel/`. Runtime performs no dictionary download. The retrieval notice inventory `packages/retrieval-kernel/notices/GAPS.json` lists unresolved upstream notice supply; packaging does not claim those gaps are settled. No CLI or MCP face is installed in a Sandbox image.

The retrieval builder keeps the Lindera dictionary archive and generated dictionary files under `/build/target/lindera`, inside the same BuildKit cache mount as Cargo artifacts. Incremental source builds therefore retain the dictionary files referenced by cached build-script output. The IPADIC license is copied to `/out/licenses/IPADIC-COPYING` on each build before runtime packaging.

The image defaults to server mode with the existing bootstrap admission and requires the existing deployment-specific `BETTER_AUTH_SECRET`. The packaged disposable smoke explicitly selects local mode and sends its requests inside the container. The entrypoint derives Caddy binding from that mode: server mode exposes its listener, while explicit local mode forces container loopback. This derived address is not an independent operator trust setting. NanoCore itself remains on loopback behind Caddy.

For a non-loopback deployment, terminate HTTPS at the declared fronting proxy and keep the App's plaintext listener on its private backend path. The public-origin setting and forwarded headers do not prove TLS. Do not expose the plaintext App listener directly to remote clients carrying credentials. [Remote Auth Credential Bootstrap owns this transport boundary.](legacy:docs/specs/20260704-remote_auth_credential_bootstrap.md#transport-requirements)
