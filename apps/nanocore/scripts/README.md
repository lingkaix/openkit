# NanoCore Scripts

Run these through the package commands in the [NanoCore guide](../README.md).

- `build-control-store-worker.mjs` runs after TypeScript in the build. It bundles the storage worker and the file worker into `dist/storage/`. Each bundle holds one copy of the internal modules; native addons and the PDF engine stay outside. The tests build the same bundles.
- `build-source.mjs` builds NanoCore from source, and `write-source-build-identity.mjs` records the commit of a clean tree in that build. A build of a changed tree gets no identity.
- `generate-openapi.ts` and `validate-openapi.ts` make and check [the OpenAPI document](../openapi/README.md).
- `restore-data-root.ts` restores a backup of the whole Data Root while the server is stopped.
- `convert-rc7-data-root.ts` is the one-off offline conversion script that converts a stopped `v0.2.0-rc.7` Data Root into a new `v0.2.0` Data Root directory without modifying the source (`tsx apps/nanocore/scripts/convert-rc7-data-root.ts --source <rc7-root> --target <new-root> [--dry-run]`). It stays outside the compiled product bundle and is removed after v0.2.0 deployments are converted.
- `measure-streamed-tool-arguments.ts` is a measurement for development.

