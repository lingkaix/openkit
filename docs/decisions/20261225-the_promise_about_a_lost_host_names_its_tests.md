---
status: Accepted
id: the_promise_about_a_lost_host_names_its_tests
date: "2026-12-25"
level: L1
decider: Clean base sprint primary
ruling: "SUPERVISOR unit s1-canary-fixes-1225 of 2026-12-25: A-FLT-54 names its deciding test, and a test file named after a review unit gets the name of the fact that it guards"
discussion: "Comprehension test of the recovery sprint: a reader who knew only the code and the Core documents did not find the step that decides about a returning Host"
supersedes: none
---
# The promise about a lost Host names its tests

## Question

A-FLT-54 said only "review", and a reader did not find the transition and the tests that decide whether a lost Host may work again. Two entries of the retained format register named a test file whose name said nothing about its content. Where does a reader find each of them?

## Options

- Keep the texts and explain the code in a guide. Rejected. A guide would be a second home for the same fact.
- Name the transition and the deciding cases in the promise, and give files the name of their fact. Chosen.

## Criteria

Engineering Doctrine D-P6, D-P8 and D-P11; `AGENTS.md` DM, layer 2, which asks each promise for an enforcer reference.

## Choice

A-FLT-54 names the transitions H2 and S13 of the lifecycle contract and three cases. "review" stays, because no case covers a footprint that Core cannot account for. The text and the tier of the promise do not change.

The register names the test of each family by its new file: one for the preparation of a Worker environment and one for the deletion of a Worker storage. The code of the Host transitions is now `runtime/nanohost-lifecycle.ts`.

## Premises

1. The assertions of the three named cases were read against the promise.
2. The two new test files hold the eleven cases of the former file, with the same assertions.

## Effects

- `docs/core/fault-tolerance.md`, the enforcer list of A-FLT-54.
- `docs/core/retained-format-register.json`, the fixture source of "Direct Worker environment preparation acceptance" and of "Worker environment deletion receipts", and the file name in the reader boundary of the Host target.

## Reasoning

The reader of a promise needs the place where it is decided. An exact name of the transition and of the case leads there in one step.
