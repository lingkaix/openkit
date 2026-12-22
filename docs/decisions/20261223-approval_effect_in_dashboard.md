---
status: Accepted
id: approval_effect_in_dashboard
date: "2026-12-23"
level: L1
decider: CLEAN-BASE-1222 primary
ruling: "CLEAN-BASE-1222 primary 6fea68ab, repair of review2-primary-fdea4d627 A3"
discussion: "CLEAN-BASE-1222 brief, tool servers lane"
supersedes: none
---

# The Thread dashboard shows the effect of a waiting approval whole

## Question

A person may grant an approval only when its exact effect can be read whole, up to 512 KiB. The Thread dashboard is the only public read of that effect, and its budget of 32 KiB dropped a longer one. A person could then grant what nobody could see. Where does the complete effect come from?

## Options

- Refuse a grant whose effect does not fit in 32 KiB. Rejected. The limit of the exact effect is 512 KiB, and an administrator could never accept the Tools of a server with long descriptions.
- Add an operation that reads one effect. Rejected for now. Each client would need a second read before each decision, and the dashboard already names every waiting request.
- Leave the effect of a request that waits for a decision out of the budget of the dashboard. Chosen.

## Criteria

Engineering Doctrine D-P5, D-P6 and D-P15.

## Choice

`threadDashboardBytes` counts a dashboard without the effects of the requests that wait for a decision. Everything else keeps the budget of 32 KiB, and a settled effect that does not fit is left out whole. An effect keeps its own limit of 512 KiB, and above it the grant is refused.

## Premises

1. A long effect is rare, and it leaves the dashboard with the decision.
2. A dashboard names at most eight requests.

## Effects

- `packages/app-api-schemas/src/dashboard.ts`: `ThreadDashboardResponseSchema`, `threadDashboardBytes` and `THREAD_DASHBOARD_MAX_BYTES`.
- `apps/nanocore/src/runtime/team-tools.contract.test.ts`: proves that a change longer than the budget is shown whole and can be accepted.

## Reasoning

The budget protects a view that is read often from growing with its history. The effect of a waiting decision is not history: it is what the person has to read now.
