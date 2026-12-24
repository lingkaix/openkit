# Container Artifact Tests

This directory owns tests for NanoCore container build and run artifacts; the artifacts themselves remain under the repository's Docker and script paths.

## File Map

- `container-images-manifest.test.ts` validates the image catalog: existing Dockerfiles and smoke scripts, the empty common worker base, the ordered four-runtime deployment set, and digest-pinned release bases.

The host persistence smoke lives in `../storage/app-persistence-smoke.test.ts` because it arranges storage-owned rows directly. It verifies the SQLite-owned Workspace record through `workspace.list` after restart; its layout checks cover directories, configuration, and smoke markers without requiring a `workspace-record.json` projection.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/docker` and the relevant built-process smoke tests after changing a container artifact.

See [NanoCore README](../../README.md) for package-level container and smoke commands.
