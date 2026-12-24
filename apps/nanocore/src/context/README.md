# Model Context

This directory makes what a model reads: the messages of an internal Agent from the stored history, and readable forms of images and documents.

## Messages

- `projection-policy.ts` decides for each kind of Item whether a model sees it, and gives a reason for each one that it does not see.
- `llm-projection.ts` makes the messages and the digest that names this exact context. It sends nothing and changes no history.
- `model-request-admission.ts` estimates whether a request fits the model, before it is sent: from the bytes of the complete request, a fixed amount for each inline image, and the room for the answer. It is a local estimate; no provider confirms it.

## Images and documents

`../runtime/openkit-work-sources.ts` decides which source a Worker may read; the processors here decide nothing about access.

- `bounded-source-view.ts` gives a preview or a range of a text, with the place to go on.
- `pdf-text-layer.ts` gives the text of a PDF page by page. `pdf-text-layer-child.ts` cuts the file into pages, and the pinned program `weavon` reads each page. A page without text is named; that does not prove that it is empty.
- `vision-view.ts` gives a JPEG of an image or of one PDF page, whole or cut, made by `vision-view-child.ts`.
- `weavon-document-text.ts` starts `weavon` for a file. It can also read DOCX, PPTX, ODT, EPUB and HTML, but no production code uses that part.
- `media-process.ts` holds what they share.

The rules for all of them:

- The parser runs in a child process with limits and an almost empty environment, never in NanoCore itself. The limits stand at the top of each file.
- Core checks the digest of `weavon` (`scripts/document-reader-tools.json`) and the directories above it before each use.
- The input is a private copy with a checked digest. Core removes it after the child has ended, and keeps its space reserved until then.
- A failure gives a closed reason, without a path, an error text of the child or a part of the source. When a program is missing, the source counts as not readable; there is no other parser.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/context` and the tests of `../runtime/openkit-work-sources.ts`.
