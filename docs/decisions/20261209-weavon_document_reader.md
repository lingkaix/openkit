---
status: Accepted
id: weavon_document_reader
date: "2026-12-09"
level: L2
decider: engineer
ruling: ENG-WEAVON-1209
discussion: "ENG-WEAVON-1209 and WEAVON-SPIKE measurement report"
supersedes: none
---
# Adopt Weavon as Sandboxed Plain-Text Document Reader

## Question

How should NanoCore derive bounded plain-text representations for non-PDF document Artifacts (DOCX, PPTX, ODT, EPUB, HTML) that previously ended as `unsupported` descriptors, without weakening isolation, resource ceilings, or the existing PDF page-locator contract?

## Options

- Keep non-PDF document formats as `unsupported` descriptors until a unified multi-format engine with native page locators exists. Rejected: agents cannot read common office, ebook, and HTML Artifacts today, and PDF page offsets do not block non-PDF plain-text support.
- Replace the PDF.js text-layer path with a single whole-file Weavon invocation at the same time. Rejected: the measurement spike showed Weavon 0.3.0 emits no per-page byte offsets, page counts, or image-only page flags, so swapping PDF requires a separate per-page adapter unit (WEAVON-B).
- Add Node.js parser libraries per format inside NanoCore. Rejected: multiplies untrusted parser attack surfaces inside the Node process instead of isolating untrusted documents behind one static sandboxed child binary.
- Adopt pinned Weavon 0.3.0 behind the existing Artifact derived-representation slot for `docx`, `pptx`, `odt`, `epub`, and `html`, running under the same short-lived child envelope as `pdf-text-layer.ts`, while keeping PDF on PDF.js unchanged. Chosen.

## Criteria

- Engineer ruling ENG-WEAVON-1209.
- Product Vision and Engineering Doctrine D-P4, D-P5, D-P8, D-P13, and D-P15.
- Preserve existing Context Package representation shapes and PDF text-layer invariants without adding new durable schemas or compatibility shims (DA-1, DA-3, Q-2).
- Follow W-12 repository examples: `apps/nanocore/src/context/pdf-text-layer.ts` for isolated child supervision, private staging, and value-free failures; `scripts/install-security-tools.mjs` for multi-architecture SHA-256-verified binary distribution.

## Choice

Adopt Weavon 0.3.0 as the sandboxed plain-text document reader for five Artifact media types that Weavon 0.3.0 reads cleanly: DOCX (`application/vnd.openxmlformats-officedocument.wordprocessingml.document`), PPTX (`application/vnd.openxmlformats-officedocument.presentationml.presentation`), ODT (`application/vnd.oasis.opendocument.text`), EPUB (`application/epub+zip`), and HTML (`text/html`). PDF remains on the existing PDF.js path unchanged.

Reuse the existing representation slot in `apps/nanocore/src/context/artifact-source-files.ts` (`representationId`, `representationDigest`, `representationByteLength`, and `openRepresentation`) with a dedicated representation ID prefix `weavon-plain-v1:sha256:<processor-digest>` and no page locators; `apps/nanocore/src/context/worker-source-read.ts` serves bounded UTF-8 byte-range chunks for these representations just like `original-utf8`, reporting `coverage.provesCompleteBodyAbsence: false`.

Run Weavon in a short-lived child process under the same envelope as `apps/nanocore/src/context/pdf-text-layer-child.ts`: fixed arguments `--sandbox --no-config --diagnostics=json -f <format> -t plain <staged-input>`, `cwd=/`, minimal environment `{ LC_ALL: 'C', LANG: 'C', TZ: 'UTC' }`, private read-only staging through `@openkit/storage`'s `withStagedMediaSource`, and parent-enforced ceilings (64 MiB input cap, 2 MiB output cap, 64 KiB diagnostics stderr cap, 2048 MiB virtual address-space ceiling enforced via the trusted system `prlimit --as=<bytes> --` at fixed `/usr/bin/prlimit` or `/bin/prlimit` with no `PATH` or environment override and no shell, and 20 s wall-clock SIGKILL). Before either `--version` or conversion spawns, NanoCore resolves the executable's real path, refuses executables or any ancestor directory up to `/` writable by group or others (except root-owned sticky directories such as `/tmp`) or owned by neither the current user nor root, and verifies its SHA-256 against the per-platform extracted binary digest pinned in `scripts/document-reader-tools.json` (cached by resolved path and file metadata and re-checked for replacement before spawn); any hash mismatch, unsupported platform, version drift, untrusted path permission/owner, or missing system `prlimit` fails closed as `dependency-unavailable` so the Artifact stays `unsupported`. Parse `--diagnostics=json` in the parent to classify `encrypted`, `invalid-document`, `resource-limited`, `cancelled`, and `dependency-unavailable` while never returning host paths, raw stderr, or source bytes.

Known limit: same-user replacement between hash check and exec is out of scope (host trust boundary).

Distribute pinned Weavon 0.3.0 Linux static musl archives for both `amd64` and `arm64` via `scripts/document-reader-tools.json` and `scripts/install-document-reader.mjs`, pinning both archive and extracted binary SHA-256 digests and following the multi-architecture `scripts/install-security-tools.mjs` pattern (reusing `verifyToolDownload` before `tar -xOf` extraction and on the extracted binary) rather than `scripts/download-native-client-tools.mjs` (which is `linux/amd64`-only and stages raw packages without extraction). Install the verified binary in `containers/app/Dockerfile` and `containers/test-env/Dockerfile` and expose `pnpm document-reader:install` for local provisioning. When the binary is absent, unverified, or `prlimit` is unavailable at runtime, `processWeavonDocumentText` returns `dependency-unavailable` and `prepareArtifactSourceInputs` fails closed with an `unsupported` descriptor (`representationId: 'unavailable-weavon-plain-v1'`) and no crash.

Deferred work: swapping the PDF text layer onto Weavon via a per-page splitter/adapter is deferred to WEAVON-B; PDF page rasterization stays on PDF.js; new representation shapes, dedicated MCP exposure, WASM execution, and OCR are deferred to later units.

## Premises

- none registered

## Effects

- `docs/core/knowledge.md` adds the Artifact Derived Views section describing bounded derived plain-text representations for admitted document media types and fail-closed missing-reader behavior.
- `apps/nanocore/src/context/weavon-document-text.ts`, `apps/nanocore/src/context/artifact-source-files.ts`, and `apps/nanocore/src/context/worker-source-read.ts` implement and serve `weavon-plain-v1` derived representations for DOCX, PPTX, ODT, EPUB, and HTML Artifacts.
- `scripts/document-reader-tools.json`, `scripts/install-document-reader.mjs`, `package.json`, `containers/app/Dockerfile`, `containers/test-env/Dockerfile`, and `scripts/docker/test-image-tag.mjs` pin and distribute Weavon 0.3.0 with SHA-256 verification.

## Reasoning

The WEAVON-SPIKE measurement confirmed that Weavon 0.3.0 is a self-contained static musl binary that accurately converts DOCX, PPTX, ODT, EPUB, and HTML (including tables and CJK text) into UTF-8 plain text while blocking document includes and network fetches under `--sandbox`, and confirmed that its lack of page byte offsets prevents an immediate PDF drop-in replacement. Splitting the capability gain (WEAVON-A) from the per-page PDF adapter (WEAVON-B) delivers immediate agent readability for five previously unsupported formats without introducing new persisted schemas, new MCP tools, or regressions on the PDF text-layer and vision paths. Reusing the `pdf-text-layer.ts` child envelope and the `install-security-tools.mjs` checksum-verified installer pattern keeps security containment and supply-chain verification uniform across NanoCore.
