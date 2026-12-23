# Conversation

The conversations of people: whom they can address, the messages that they send, and the answers of the Personal Assistant. This directory implements `conversation.navigation`, `conversation.targets` and `conversation.submit`. It does not own the Turn machinery (`../runtime`), the model Gateway (`../composition/gateway.ts`), the Tools of the Assistant (`../internal-agents`), or what a Worker does with its work.

## Who decides what

`conversation-operations.ts` composes the module and decides what every message shares: the admission of the person (`authorizeWorkspace` with the policy operation `turn.run` — change there who may give work to a Worker, and `conversation-gives-work-to-a-worker.contract.test.ts` fails when it breaks), the split of every submission into a check and a send, and the repeat rule: a repeat gets the first result, also when the same message would be refused by now, and the same request with other content is refused.

**A reply of the Assistant** is decided by `assistant-reply.ts`. The message and its Turn are stored in one write, and the answer runs inside that accepted Turn: the caller's connection does not limit the run, and a process stop ends the Turn as interrupted. Every message is admitted by the facts of this moment — the person may talk to the Assistant in this Thread only while the Policy of the server allows it — and a refusal stores nothing. A question of the Assistant is a successful submission with the outcome `clarification-needed`, answered with 202.

**Work for a Worker** of the Workspace or of the Thread is decided by `worker-messages.ts`, and `targets.ts` says what each target offers. The message and the Worker Turn that it starts are stored in one write. The answer comes when the Turn is stored and Execution has it, not when the work ends; the Turn then shows the work. When the process stops after the write and before the handover, a repeat hands the stored Turn over — nothing starts twice. A repeat of the same request returns the same Turn and asks no model.

**A proposal and its confirmation** are decided here by `assistant-handoffs.ts`; the Tool with which the Assistant proposes belongs to `../internal-agents/handoff-tools.ts`. The proposal lives in the user-input-request Item of the answer, the confirmation is the user-input-response of the person, and the work starts when the Thread settles, one start per Thread at a time. What exists by the evidence of the owner decides, not the reply: after a crash the next event of the Thread or a restart tries again and finds what exists by then. A server that starts no work now (`scheduler_unavailable`, `agent_work_paused`) starts and stores no work, and the conversation says so; the person can ask again.

**Files of a message** are decided by `message-files.ts`. The message and the bytes of its files come in one body, and everything about the message is checked before the first byte of a file, and again after the last one, because a person can lose access while a long upload runs. The bytes are received completely before the message is stored. A JSON-only message that names new files is refused with `file_input_bytes_required` and stores nothing.

`navigation.ts` pages the Threads of a person by the state a person acts on — working, needs-you, idle — and a cursor names the last row that its page showed.

## Facts that are easy to break

- A confirmed proposal starts once and as itself: as the person who confirmed, with the confirmed words, in the Workspace it names, and a repeat or a race starts nothing twice.
- Nothing leaves a private conversation unasked: the whole Workspace can see a Task, so a message that starts one from a private Thread needs the confirmation of the person (`file_handoff_confirmation_required`).
- An answer is published only while what it read stays open to the person: what the Assistant read is asked for again before each model call and before the answer is published.

## Where the proof lives

`assistant-hands-over-work.contract.test.ts` shows the proposal and its confirmation through the public operations, `assistant-reads-history-and-skills.contract.test.ts` the reading of the Assistant, `conversation-gives-work-to-a-worker.contract.test.ts` the way to a Worker, and `files-with-a-message.contract.test.ts` the files. The owners behind the links: `../runtime/assistant-handoffs.ts` stores the confirmed work, `../internal-agents/assistant-turn.ts` ends an accepted Turn always, and `../auth/operation-authorizer.ts` owns the admission itself.
