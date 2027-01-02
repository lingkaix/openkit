# Docker App Image

The `containers/app/Dockerfile` image is the app deployment contract for single-container server trials and dogfooding.

It builds `@openkit/protocol`, `@openkit/core-client`, `nanocore`, and `web`, then ships built NanoCore files, production NanoCore dependencies, Drizzle migrations, data templates, web SPA assets, Caddy, and `tini`.

The image defaults to server mode and exposes the Caddy HTTP port. Use the existing server bootstrap admission to establish administrator access.

NanoCore's App HTTP/1.1 listener stays loopback-only and is exposed through Caddy. A configured private NanoHost HTTP/2 listener uses a different local port and is never published or proxied by the app image.

## Build

```bash
scripts/docker/build-image.sh app
```

The image is built from the digest-pinned `node:26.15.1-trixie-slim` tag to match `.node-version`.

The builder enables pnpm 10 through Corepack, installs native build tooling for `better-sqlite3`, builds the workspace packages in dependency order, and uses `pnpm deploy --prod --legacy` to create the production NanoCore tree.

Worker runtimes are packaged separately under `containers/workers/` and `containers/worker-runtimes/`.

## Database Changes

Package the complete `apps/nanocore/drizzle/` tree, including each database scope's SQL and Drizzle journal. NanoCore applies pending migrations through Drizzle before admitting dependent product work; build and tool-version smoke checks do not exercise an existing deployment's schema. The [NanoCore storage guide](../../apps/nanocore/src/storage/README.md) has the commands to write a migration for each scope.

NanoCore never adopts a different baseline and never resets data at start. A test database on an older baseline needs an operator while NanoCore is stopped: compare the actual schema with the candidate, and do not stamp the new baseline because the name of the migration is the same. After a release, append SQL and do not rewrite a migration that was applied. Going back to the previous image does not undo a committed data change. A published update without a storage change can use the update helper; it refuses when any shipped migration journal differs, including nested service and extension journals. A v0.2.0-rc.8 deployment requires a fresh Data Root installation rather than an in-place migration; see [From RC8 to RC9](../../skills/openkit-ops/references/nanocore-operations.en.md#from-rc8-to-rc9). The host helper needs Docker Buildx; digest inspection uses `{{json .Manifest.Digest}}`.

### Frozen v0.2.0 Storage Baseline

Package one `0000_baseline.sql` at journal index 0 for each Core, User, Workspace, App, and provisioned service or extension owner. The Control Kernel opens first. Service and extension journals migrate independently after kernel readiness. Check each expected owner and applied ledger. Report degraded dependent routes when an owner fails.

The v0.2.0 image requires the frozen Core baseline identity. Install on a fresh Data Root under the [serial storage reinstall](persistent-live-acceptance.md#v020-storage-reinstall). Before replacing the installation, seal an offline predecessor archive with its committed WAL and prove it on a local isolated restore. On cutover failure, stop and fence the replacement and bring back the matching predecessor image and verified whole-root archive with protected bindings. An image-only swap can replay predecessor SQL against a different baseline.

## Run

Before starting server mode, supply a stable deployment-specific `BETTER_AUTH_SECRET` with at least 32 characters after trimming. The helper loads it from its existing private environment file or the calling shell and forwards its name to Docker, without putting its value in arguments. Keep the same secret across restarts. Bootstrap also requires this signing secret.

On first run the helper writes `config/boot.jsonc` with `"mode": "server"` and does not write `config/server.jsonc`. Open the exact address printed by the helper (`OPENKIT_APP_PORT`, default `7080`). Boot cannot hold `server.publicBaseUrl`. The helper preserves an existing `config/boot.jsonc`. A Data Root that still has `config/server.jsonc` is an earlier-release root: the helper refuses it before database admission or container replacement, leaves every byte unchanged, and does not restore that file. A linked or non-directory `config` path is refused before any write.

For the standard local dogfooding setup, use the repo-level helper:

```bash
pnpm run app:run
```

The helper starts server mode and creates `~/nano-data` when it does not exist, loads `~/nano-data/secrets/openkit.env` when that file exists, writes `config/boot.jsonc` only on a fresh Data Root, mounts that data root into the app container, and serves the web UI at `http://127.0.0.1:7080`. An established Data Root that is missing Boot is refused. An earlier-release root is refused unchanged. On a fresh Data Root, Core then seeds the shipped Provider profiles, Gateway routes, role profiles and Agent manifests into SQLite standing configuration. The helper does not write those files. Leftover Provider files on a current Boot root do not block seed and do not select forwarded environment variables.

Web first login needs the exact public origin. After the first start, stop the App before any administrator exists. If the selected release ships `openkit-operator bootstrap set-browser-origin`, publish `http://127.0.0.1:7080` or the selected `OPENKIT_APP_PORT` origin with that stopped command, then start the App again. If that command is not in the selected release, create the first owner through the CLI `bootstrap.consume` path. Do not put the origin into Boot, and do not weaken the browser origin check.

Rebuild the app image before starting it with:

```bash
pnpm run app:run --rebuild
```

A fresh local App starts with official Provider profiles and no connected API keys. Putting a key in `~/nano-data/secrets/openkit.env` or exporting it in the host shell does not connect the default OpenRouter profile, because that profile names a Vault reference. As the administrator, connect the Provider in **Settings → Models and providers** and store the API key through Vault, following [Connect Your First Working Model](../../skills/openkit-ops/references/getting-started.en.md#connect-your-first-working-model).

For a direct Docker run, create three private directories on the host, `$HOME/openkit-data`, `$HOME/openkit-data.backups`, and `$HOME/openkit-data.telemetry` (omit the `.telemetry` directory and mount when `OTEL_SDK_DISABLED=true`). Write `$HOME/openkit-data/config/boot.jsonc` with `"schemaVersion": 1` and `"mode": "server"` first. Do not write `config/server.jsonc` on that fresh root. The second mount keeps deployment backups on the host when Docker removes the container, and the third mount keeps compressed `.jsonl.gz` operational telemetry on the host across container replacement without including it in Data Root backups; without the third mount on a mounted `/data/openkit`, NanoCore leaves local telemetry storage off rather than writing into the container layer.

```bash
docker run --rm -it --env BETTER_AUTH_SECRET -p 127.0.0.1:8080:8080 \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=5 \
  --mount "type=bind,src=$HOME/openkit-data,dst=/data/openkit" \
  --mount "type=bind,src=$HOME/openkit-data.backups,dst=/data/openkit.backups" \
  --mount "type=bind,src=$HOME/openkit-data.telemetry,dst=/data/openkit.telemetry" \
  openkit/app:dev
```

Explicit local mode confines Caddy to container loopback. Published Docker ports do not expose that listener; use server mode for access from outside the container. TLS does not authorize a non-loopback local NanoCore bind.

Caddy serves the SPA from `/srv/web`, proxies ordinary `/api/*`, `/internal/*`, and exact `/mcp` requests to the NanoCore App HTTP/1.1 listener on loopback without stripping route prefixes, returns `404` for `/api/nanohost/transport/*`, and disables gzip plus enables immediate flushing for turn SSE routes.

When a Linux host already has the restricted App-update identity configured, in-product App update also needs the existing protected identity and known-hosts files bind-mounted read-only at `/run/openkit/app-update/id_ed25519` and `/run/openkit/app-update/known_hosts`. Recreate or replace that App with those two binds and every other current mount unchanged. The generic `pnpm run app:run` helper does not know a deployment's App-update host paths and does not enable host-update authority. Do not write key values into the image, Data Root, or this cookbook.

## Smoke

```bash
scripts/docker/smoke-image.sh app
```

The smoke command reports Node, pnpm, and Caddy versions, checks recovery packaging, and starts the ordinary App entrypoint in explicit local mode with a disposable Data Root. Its requests stay inside the container. It requires `/api/health` through Caddy within 60 seconds and checks the SPA root, then stops the server and removes its temporary data. This catches startup failures in the production `pnpm deploy` dependency layout.

The stopped-server recovery packaging probe uses only disposable bind mounts and never starts NanoCore or Caddy:

```bash
OPENKIT_TEST_APP_IMAGE_RECOVERY=1 pnpm run test:app-image-admin-recovery
```

Build `openkit/app:dev` first. Do not point this probe at an active or persistent deployment.

## Persistence Smoke

Run the host-side persistence smoke after building the app image:

```bash
scripts/docker/app-persistence-smoke.sh
```

The script starts explicit local mode and sends HTTP requests from inside the disposable container, through its loopback Caddy listener. It starts the `openkit/app:dev` image as container `openkit-app-persistence-smoke-<pid>` with a temporary host directory mounted at `/data/openkit`, seeds a minimal `config/boot.jsonc` only on that smoke-created temporary root, verifies `/api/health` and the SPA root through the public Caddy route, creates a Workspace through `POST /api/app/operations/workspace.create`, writes smoke-owned runtime and log markers, and restarts the container with the same mount. Before and after the restart it asks the serving Core for the User and the access to the Workspace (`caller.read`), the Workspace record (`workspace.list`), and the selected Workspace database (`storage.layout-report`). The User, the record's ID, name, owner and revision, and the database path must not change, and that database file must exist on the host mount. The remaining checks verify the canonical data-root directories, configuration, and markers; they do not require a `workspace-record.json` projection.

The PASS summary covers `server/db/core.sqlite`, `config/boot.jsonc`, `server/files`, `server/runtime`, `server/vendor`, the personal `users/<recordedUserId>` subtree, the canonical `workspaces/<workspaceId>` subtree, an agent resolved-snapshot marker, and server and Workspace log markers.

Override the image when needed. Mutating persistence smoke requires a new disposable `OPENKIT_APP_SMOKE_DATA_ROOT` or the default temporary root. An existing path or link is refused before mount, seed, Workspace creation, or marker writes. `OPENKIT_APP_SMOKE_ASSERT_ONLY=1` keeps the read-only layout assertions on an existing real directory and does not start a container. It requires `OPENKIT_APP_SMOKE_WORKSPACE_ID`, `OPENKIT_APP_SMOKE_USER_ID`, and `OPENKIT_APP_SMOKE_WORKSPACE_DB` (the database path relative to the data root) from the caller. It checks the layout for those values and does not observe which User or database Core selects.

## Packaged UI E2E

Run the host-side packaged UI e2e after building the app image:

```bash
scripts/docker/e2e-app.sh
```

The script starts `openkit/app:dev` in server mode with a new temporary data root, seeds Boot on that disposable fixture, enables the simulator executor, publishes only the public Caddy route, and runs `pnpm --filter @openkit/web e2e:staging` against that route. The staging browser test completes first-owner bootstrap and sign-in, checks packaged health and UI routes, and verifies that the fixture secret does not reach browser markup, storage, console output, or container logs. Packaged UI Provider setup remains with the current test owner.

Override the image, host port, provider id, or fixture secret when needed. `OPENKIT_APP_UI_E2E_DATA_ROOT` is accepted only when that path does not already exist, including as a link. An existing path is refused before any Boot write.

```bash
OPENKIT_APP_IMAGE=openkit/app:dev \
OPENKIT_APP_UI_E2E_PORT=18081 \
OPENKIT_APP_E2E_PROVIDER_ID=provider_app_redaction \
OPENKIT_APP_E2E_SECRET=sk-FAKE_5dc3 \
scripts/docker/e2e-app.sh
```

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `CADDY_HTTP_PORT` | `8080` | Public HTTP port served by Caddy. |
| `OPENKIT_HTTP_PORT` | `4317` | App-image alias for the internal NanoCore HTTP port; the entrypoint exports it to NanoCore's `PORT`. |
| `OPENKIT_CORE_MODE` | `server` | NanoCore mode. Explicit local mode confines both listeners to loopback. |
| `OPENKIT_BIND_HOST` | `127.0.0.1` | NanoCore bind host, kept on loopback unless explicitly overridden. |
| `OPENKIT_DATA_ROOT` | `/data/openkit` | Mounted persistent data root for SQLite, config, server runtime, personal user state, and canonical Workspace state. |

NanoCore's actual HTTP port environment variable is `PORT`.

The app entrypoint accepts either `OPENKIT_HTTP_PORT` or `PORT`, requires them to match if both are set, and then exports `PORT` before starting NanoCore.

## Image Boundary

Caddy, App persistence, and runtime persistence belong to the root `Caddyfile` and [the App image guide](../../containers/app/README.md). This recipe keeps the build, shell, and smoke commands.
