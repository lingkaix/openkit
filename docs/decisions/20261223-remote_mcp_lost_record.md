---
status: Accepted
id: remote_mcp_lost_record
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 supervisor
ruling: "CLEAN-BASE-1222 supervisor 2a9b2532, 2026-12-23 05:52Z, order (1) for the remote MCP entry"
discussion: "CLEAN-BASE-1222, review of 4867ba4c7, finding A1"
supersedes: none
---

# A lost Audit record does not change the outcome of a remote MCP call

## Question

A Tool call at `/mcp` was done, and then its record in the server Audit cannot be written. What does the agent read?

## Options

- Answer that the call failed. Rejected. It is not true, and the agent can do the work twice.
- Answer with the result alone. Rejected. Nobody outside the operator log learns that the record is in doubt.
- Answer with the result, and say after it that the record is not confirmed. Chosen.

## Criteria

Engineering Doctrine D-P13 and D-P15. The tier 1 rule in `docs/core/doctrine.md` that the system never reports a result that did not happen.

## Choice

The end of a call and its Audit record are two outcomes. A call that was done stays done. When its record cannot be written, the answer holds the result, then `auditRecord: "unknown"` and the advice not to repeat the call. The cause goes to the operator log, and the Audit gets no record of a failure that did not happen.

## Premises

1. The operation and the record of the entry are two writes, so the first can be done when the second is refused.

## Effects

- `apps/nanocore/src/remote-mcp-routes.test.ts`, case "is never a failure of a call that was done, when the record cannot be written": owns this answer.

## Reasoning

This adds to the decision in [An outside agent works through the ordinary admission of its person](20261223-remote_mcp_entry.md) and replaces none of it.
