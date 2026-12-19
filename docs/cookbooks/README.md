# Cookbook Index

Use this index to find the repository's reusable operational guides before performing a product procedure.

## Available Cookbooks

- [Persistent live acceptance](./persistent-live-acceptance.md): reuse an authorized deployment for in-product workloads and external remote-MCP L6, with public evidence and bounded operator diagnosis
- [Release](./release.md): cut a semantic version tag from `main`, run the release gate, publish GHCR images, and verify GitHub Release notes
- [Docker app image](./docker-app.md): build and run the single-container app image with Caddy, NanoCore, and web assets
- [Test execution image](./docker-test-env.md): build, run, and troubleshoot the `test-env` image in which CI runs every `any` repository check
- [Testing and verification](./testing-and-verification.md): current test matrix (L0–L6), `any`/`host` placement, `TMPDIR` and ambient isolation, canonical verification commands, CI/hook gates, and fixture-ownership routing
- [NanoHost real-use host](./nanohost-real-use-host.md): use `pnpm host:provision a1`, `pnpm host:assert a1`, `pnpm host:nanohost:bring-up a1`, and `pnpm host:teardown a1` for the exact A1 host workflow, then retain the redacted result at `temp/state/nanohost/host-manifest/a1/result.json`
- [OpenShell upgrade](./openshell-upgrade.md): update the one supported matched OpenShell release, run the fast NanoHost integration foundation, perform the opt-in real-stock qualification when its host and runner are admitted, and diagnose candidate regressions without weakening accepted bounds

`legacy:docs/cookbooks/identifier-cutover.md` is the archived pre-stable identifier-cutover procedure marker.

Optional Python, Go, Rust, and Zig setup content is folded into [the toolchain guide](../toolchain.md#optional-language-stacks).

## Working Rules

- Read the cookbook that matches your task before performing the procedure.
- Run cookbook commands as bare commands; `docs/toolchain.md` owns how the pinned toolchain reaches `PATH`.
