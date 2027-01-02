# Retrieval Kernel

This package is the local search program of OpenKit, in Rust. It searches text by words (BM25), by an exact string and by a regular expression, and knows how to split Chinese and Japanese. It knows nothing of people, Workspaces or permissions. NanoCore starts it, gives it only what the caller may read, and checks each result again; that side is `apps/nanocore/src/knowledge/retrieval-service.ts` and the [Knowledge guide](../../apps/nanocore/src/knowledge/README.md).

## The code

- `main.rs` has the commands. `model.rs` has the shapes of requests and results.
- `text.rs` reads text and splits it into words. `query.rs` searches. `store.rs` builds, publishes and removes an index. `digest_window.rs` looks for given digests in a file. `directory.rs` reads a plain directory.
- The limits are constants beside the code that applies them. NanoCore has its own limits for time and space.

## The service

`retrieval-kernel service --sources ROOT --store STORE` reads one JSON request for each line of its input and answers with one line. It opens no socket. It reads files only below `ROOT`, without links, and writes only below `STORE`. The operations are `publish`, `inspect`, `search`, `analyze` and `digest-windows`.

- **Scopes.** Each scope is an index of its own, and a search reads only the scopes that it names. The name of a scope is not a permission: the caller must check that first. No scope means no result.
- **Publishing.** The caller sends all documents of the scope and the generation that it saw last. The new index is complete before it replaces the old one in one step. After a crash either the old or the new one counts. Without an answer, inspect the scope and read the sources again; do not repeat the request blindly.
- **Documents.** Each has a key, a revision and the digest and size of its original. Its content is a text file, a part of one, text in the request, or text that somebody extracted from the original with the places where it came from. `text_ranges` limits which bytes can be found; an empty list leaves only the title. A document whose text is not readable, not available or too large stays in the list, and only its title and metadata, or nothing, can be found.
- **Search.** The program reads the originals again and leaves out what changed since the index was built. It returns positions in the original where it has them. A match never crosses from one permitted range into the next. A regular expression works line by line and has no backreferences.
- **Coverage.** Each result says what it could not search. `complete` means that everything that was asked was searched. For a word search it means that the best results are right, not that all are there; a caller that needs all of them also checks `enumeration_complete`.
- **Too much work.** A limit gives a partial result that says so, or the error `resource-limited`. The published index stays.

The index can always be built again from the originals. Its identity contains the lock file of the dependencies and the dictionary, so a new version builds a new index and never reads the old one.

## On the command line

```bash
retrieval-kernel index [DIRECTORY]
retrieval-kernel search lexical|exact|regex 'QUERY' [DIRECTORY] --limit 20
retrieval-kernel mcp [DIRECTORY]
```

`index` must run before a search and again after a change. The index lies in `<directory>/.retrieval-kernel`, or where `--store` says. It includes hidden files and does not follow `.gitignore`. `mcp` offers one Tool, `retrieval_search`, over standard input; it cannot write, and the caller cannot choose another directory. A Worker does not get this program.

## Build and test

`mise.toml` pins the compiler. The package scripts (`build`, `test`, `lint`, `format`) belong to the root tasks, so NanoCore always has a built program before its tests. They run Cargo through `scripts/retrieval-cargo.sh`, which runs `scripts/retrieval-dictionary.py` to verify the cached Japanese dictionary offline or fetch and verify the pinned archive on a cold cache miss; [`vendor/IPADIC-COPYING`](vendor/README.md) keeps the complete license notice. The App image builds the program for its platform and carries the [license notices](notices/README.md).

The tests use real indexes, compare the scans with an independent search, and end the program in the middle of a publication.
