# Container Image Tests

`container-images-manifest.test.ts` checks the catalog of the container images: each Dockerfile and smoke script exists, the common Worker base stays empty, the four runtime images are in order, and the bases of a release are pinned by digest. The images themselves are in `containers/` at the root of the repository.

`../storage/app-persistence-smoke.test.ts` checks that a Workspace survives a restart. It is there because it arranges stored rows directly.

Run `pnpm --filter @openkit/nanocore exec vitest run src/docker`. The [NanoCore guide](../../README.md) lists the container commands.
