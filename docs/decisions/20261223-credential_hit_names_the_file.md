---
status: Accepted
id: credential_hit_names_the_file
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary 6fea68ab
ruling: "brief-turn-ends-without-its-sandbox-1223, behaviour 5: the person learns the reason and the file, never the value"
discussion: "review2-bk-opus-322d7bcec, finding B1"
supersedes: none
---

# The answer credential_hit names the file

## Question

The Host refuses the files of a Worker, or the first files of a repository, when they contain a credential. The person must remove it. Where does the person learn in which file it is, and who else learns the name?

## Options

- Keep the answer without a name. Rejected. The person would search the whole directory.
- Name the file and the line. Rejected. The scan looks at whole contents, and a line can show a part of the value.
- Name the file to the person and to the operator. Rejected. The work in a Thread can be private, and the operator does not need the name.
- Name the file to the person who reads the Turn, and only the reason to the operator. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. Core anchors A-VLT-3 and A-VLT-15.

## Choice

The answer `credential_hit` of `workspace.collect` gets the optional member `file`: the path of one file in which the scan found a credential, from the later scan when both have one. The Host leaves the member out when the path itself has a credential, when no present file has the content, and when the path is not plain text of at most 512 bytes. Core then gives the reason without a name.

- **The person** reads the name in the end of the Turn, for the changes of a Worker and for the first files of a repository.
- **The operator** reads the reason in the log without the name.

## Premises

1. The Host checks the name with the same credentials as the content, so a name never gives a value away.

## Effects

- `apps/nanocore/src/runtime/workspace-collect-wire.ts`: `WorkspaceCollectJsonResultSchema`, member `credential_hit`, optional `file`.
- `apps/nanohost/README.md`: the answers of `workspace.collect`.
- `apps/nanocore/src/runtime/worker-files-credentials.contract.test.ts`: the cases "takes the changes only after somebody removed …" and "does not start a Worker whose repository contains a secret …" own the name in the message and its absence in the log.

## Reasoning

The member is additive, and Core and the Host ship together. An absent name is a normal answer, so a Host that cannot name a file safely never has to choose between silence about the credential and a leak.
