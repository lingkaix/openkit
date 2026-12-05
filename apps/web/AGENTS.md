# AGENTS — @openkit/web

Read `README.md` first. This file holds only the rules that apply under this path.

## Local Agent Rules

- Model asynchronous states explicitly. Coordinate concurrent requests so a stale response cannot overwrite current context and repeated input cannot duplicate a pending action. Control rendering cost, and keep components cohesive with explicit state ownership.
- Each applicable flow implements the system states and action outcomes of `DESIGN.md` §9.12–9.13 and the accessibility rules of §13 through the existing accessible primitives. A retry keeps the operation's existing identity and effect contract. Verify the relevant states and transitions, including request races, at the lowest sufficient test layer.
- Design authority is `DESIGN.md` (repo root), the applicable structured contracts, and the existing Claude Design references named by the design ledger. Do not treat the board inventory as a page-admission catalog or require a dedicated frame for every surface. Do not invent layout, interaction, color, or component behavior here. If existing references do not settle new visual intent, update the owning design guidance first.
- Component markup uses only the bridge tokens (Tailwind utilities such as `bg-canvas`, `text-fg`, `rounded-ok`, or the `--*` semantic vars). Never reference a raw Spectrum palette value, an `--s2-*` property, or a hard-coded hex, spacing, or radius literal. Colors enter only through `scripts/gen-tokens.mjs` (`pnpm tokens:generate`). Keep the token-bridge parity test green.
- Interactive primitives wrap `react-aria-components`. Never reimplement focus, keyboard, or ARIA on a decorative `div`.
- Server state uses TanStack Query over `@openkit/core-client`. UI-only state uses Zustand. Never duplicate server state into Zustand. Use the existing state and component tools; add no speculative layer.
- A surface ahead of its kernel contract stays unpublished (`DESIGN.md` §11). Keep its internal review implementation out of public navigation and routing, and do not wire its actions as if live.
