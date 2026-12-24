# Policy Kernel

`@openkit/policy-kernel` answers one question: do these facts allow this access? `evaluateAccess` takes the facts and the request, and returns allow or deny with a reason and a trace. It stores nothing and changes nothing. [Policy](../../docs/core/policy.md) says what OpenKit allows, and [the Policy code of NanoCore](../../apps/nanocore/src/policy/README.md) supplies the facts.

The package follows the terms and the meaning of NGAC (Next Generation Access Control) for the part that it has, and it must not be called a complete NGAC implementation. It has:

- users, objects, their attributes and policy classes, and how they contain each other;
- processes that act for a user;
- associations, which grant rights from a user attribute to a target;
- prohibitions for a user, a process or a user attribute.

A matching prohibition always wins, also as the reason when nothing granted the access. Facts that contradict each other are refused before any decision.

It has no administrative operations, obligations or delegated administration, and it does not remove a prohibition when a process ends; the caller supplies the current facts each time. Names of OpenKit's own features belong to the caller.

Run `pnpm --filter @openkit/policy-kernel test`; `src/conformance.test.ts` checks the NGAC part.
