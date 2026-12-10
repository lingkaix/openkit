/**
 * M2 §3 P05 Policy port marker.
 *
 * `scripts/validate-storage-access.mjs` locks `apps/nanocore/src/policy/` at its shrink-only
 * `E=92, I=63` export and cross-directory-import ceiling (`AGENTS.md` Q-7). The P05 `PolicyPort`
 * contract and `authorizeWorkspace` binding therefore export from Policy's M2-owned public seam
 * `apps/nanocore/src/auth/operation-authorizer.ts` (`./policy-port.ts`, `./policy-port-binding.ts`)
 * until K1 replaces the legacy closed-domain baseline.
 */
export {};
