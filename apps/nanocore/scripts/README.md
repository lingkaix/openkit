# NanoCore Scripts

Run these through the package commands in the [NanoCore guide](../README.md).

- `build-control-store-worker.mjs` runs after TypeScript in the build. It bundles the storage worker and the file worker into `dist/storage/`. Each bundle holds one copy of the internal modules; native addons and the PDF engine stay outside. The tests build the same bundles.
- `build-source.mjs` builds NanoCore from source, and `write-source-build-identity.mjs` records the commit of a clean tree in that build. A build of a changed tree gets no identity.
- `generate-openapi.ts` and `validate-openapi.ts` make and check [the OpenAPI document](../openapi/README.md).
- `restore-data-root.ts` restores a backup of the whole Data Root while the server is stopped.
- `measure-streamed-tool-arguments.ts` is a measurement for development.

`clean-cancelled-admission-task-checkpoints.ts` does not start now: the module that it imports was removed.
