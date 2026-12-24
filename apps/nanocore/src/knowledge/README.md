# Knowledge Format

This directory owns the portable OKF v0.2 Markdown parser, OpenKit knowledge-profile validation and the immutable notebook content boundary.

Knowledge Manager runs have a 300-second default budget. Workspace, Server and User Memory editors read the actual pinned Turn deadline when a Tool runs, including explicit longer or shorter limits; they do not start another fixed default budget. Caller cancellation still fences every editor. The role reports its owned deadline as `knowledge_manager_timeout` in the retained Turn and ordinary failure summary, and keeps caller cancellation distinct. A User Memory failure returns an already sealed role result without appending a late Status Item. A Workspace intake timeout names its admitted retained Source in the terminal result when the Notebook submission has no known or unresolved effect. A fresh `knowledge.maintain` can select that Source by ID under ordinary admission. No timeout retries a Provider call or notebook effect.

## Boundaries

- `knowledge-questions.ts` serves `knowledge.ask` and `knowledge.answer`: the Knowledge Manager runs a model in a Thread and a Turn of its own (`runtime/knowledge-work-operations.ts`). Its Tools search, read pages and read Sources that are open for whoever gets the answer; it hands in the answer with `knowledge.result` and cites only what it has read. Everything that it saw is compared with the current notebook before the answer leaves. The Turn keeps the answer with its uncertainty and its sources, so a person who opens its Thread reads all of it. A Worker asks with its Tool `knowledge_ask`, and the record of that call keeps the exact answer. The Server notebook is not read yet and is named as an unavailable source. The history of the notebook has no Tool here, because a change summary can tell about a closed page.

- `knowledge-maintenance.ts` serves `knowledge.tell` and `knowledge.maintain`. All runs of a Workspace share one Thread that the whole Workspace can read, one run at a time (`thread_busy` otherwise), and a run goes on without its caller; a repeat of the request gets the same result and asks no model again. What was told becomes a Source first, so it stays when the run fails. What is told in a private Thread is refused. The run edits a copy with `knowledge.notebook.edit` and hands it in once with `knowledge.notebook.update`. Core publishes the copy when the Workspace turned on `knowledgeMaintenance`, unless it removes a page or changes a page in `reviewRequiredPageIds`; then, and without that setting, it keeps the exact change as a Proposal. The result tells what is stored: from the last Item of the Turn, or, when the run was cut off, from the audit of the notebook. Learning from recent conversations is not connected yet. The daily schedule asks for this same maintenance once each UTC day when `knowledgeMaintenance.schedule.enabled` is on. The existing execution scan wakes that pass. A skip, including a pause or a history read that fails, is an Audit event and opens no Turn.

- `knowledge-reading.ts` holds the Tools with which both kinds of runs read pages and Sources.

- `notebook-gate.ts` lets one change of a notebook run at a time, `notebook-edit.ts` checks the edit of a notebook of a Workspace or of the server before it becomes a commit, and `proposal-preview.ts` shows both texts of a page that a Proposal changes.

- `server-knowledge.ts` serves the operations on the notebook of the server, for people who administer the deployment. `server-knowledge-service.ts` reads and changes its files, and `../storage-operations/server-knowledge.ts` keeps the published head, the Proposals and the decisions in the Core database. Maintenance is the same as for a Workspace (`MaintainedNotebook`), but only a person asks for it, because every administrator reads its Thread. `knowledge.retrieval` reads this notebook when the request names it.

## Verification

Run `pnpm --filter @openkit/nanocore exec vitest run src/knowledge` and the affected Knowledge Store tests.
