/**
 * Three-state A2UI render model (DESIGN.md §10).
 *
 * No dead ends: streaming skeleton → rendered (whitelist) → plain-content fallback.
 * An unknown component degrades to content; never an error card or embedded frame.
 */

/** In-thread generative surface presentation state. */
export type GenerativeRenderState = 'streaming' | 'ready' | 'fallback';
