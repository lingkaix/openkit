# App Image

This image has NanoCore, the Web app, Caddy, the database migrations, the configuration templates and the local search program, behind one HTTP port. [The cookbook](../../docs/cookbooks/docker-app.md) tells how to build, run and test it, and [the operations manual](../../skills/openkit-ops/references/nanocore-operations.en.md) how to update, back up and restore a deployment. It runs no agents.

## Start and stop

`entrypoint.sh` starts NanoCore on the loopback address, waits until it is healthy, and then starts Caddy. When one of them ends, the container ends, so its restart policy starts both again. The health check asks for the Web page and for `/api/health`, both through Caddy.

The image starts in server mode and needs a `BETTER_AUTH_SECRET`. A fresh Data Root uses `config/boot.jsonc` for that mode and does not need `config/server.jsonc`. An earlier-release root that still has `config/server.jsonc` is refused unchanged. In local mode Caddy listens only inside the container, because everybody who reaches it would be the local person. The port speaks plain HTTP: put a proxy with TLS before it. A forwarded header is no proof of TLS.

## What Caddy lets through

The `Caddyfile` at the root of the repository passes `/api/*`, `/internal/*` and exactly `/mcp` to NanoCore and serves the Web app for other reads. The addresses `/v1` and `/api/nanohost/transport/*` answer 404: the model gateway and the connection of a NanoHost are not public. Caddy closes an idle connection to NanoCore long before NanoCore does, so it never uses one that is just ending.

## Commands inside

- `openkit-operator` makes a new administrator credential while the server is stopped.
- `openkit-restore` puts a backup into a Data Root while the server is stopped. It replaces the directory with a rename, so mount its parent and not the Data Root itself.

The program that updates a deployment runs on the host and not in the image; [app update](../../apps/nanocore/src/app-update/README.md) describes both sides.

## Rules for the build

- Every download is checked against a committed digest. Caddy comes from its own release, because the one in Debian is older.
- The build writes the release tag and the commit to `/usr/local/lib/openkit/release-identity.json`. It is a file and not an environment value, because an update copies the environment of the old container. A build that does not know its commit writes no file, and Core then reports an unknown version. A release build also writes `workerImage` there: the reference of the Worker image of the same release, by its digest, and the digest for each platform. The release workflow builds the App after that Worker image passed its test on every platform, and the test of the App compares the two. Any other build leaves it out.
- `UV_THREADPOOL_SIZE` is set in the image, because Node reads it only at its start.
- The license notices of the search program are in `/usr/local/share/licenses/retrieval-kernel/`.

## Verification

```bash
scripts/docker/smoke-image.sh app
node --test tests/app-image-entrypoint.test.mjs
```

The first checks a built image with temporary data. The second checks the routes, the timeouts and the entrypoint without an image.
