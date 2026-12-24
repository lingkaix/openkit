# Runtime security

`security.pauseAgentWork` is an administrator-owned persistent Server configuration switch. Boot reads it before scheduling. New agent admissions, scheduled work and public remote Gateway calls refuse while paused, with fresh checks before execution effects. A Turn that is already queued waits and starts after the pause, also after a restart; a person can still stop it. A Turn that already has its place when the pause begins, and has not started its Worker, ends with `agent_work_paused`. Existing running Turns continue; reads, answers, cancellation, credential revocation and configuration changes remain available. Clearing the switch wakes waiting outcomes and Goals through their existing owners. Each actual switch change supplies an R1 Server configuration event.

`context-influence.ts` classifies whether a received conversation Item externally influences its context. Missing ancestry is unknown and therefore influenced, never newly clear. Unknown ancestry stays influenced; a later edit or lifecycle replacement cannot clear it. Tool arguments alone are not a received result, and ordinary model output does not independently taint a known-clear source context. Consumers carry the restriction into governed Knowledge or Memory content before it reaches an executing context.

## Checks

The two modules are covered through the suites of their consumers with NanoCore's Vitest configuration.
