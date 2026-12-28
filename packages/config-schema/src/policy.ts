/**
 * Config kinds represented by schema and policy catalogs.
 */
export type ConfigCatalogKind =
  | 'server'
  | 'gateway'
  | 'internal-role'
  | 'model-catalog'
  | 'model-preset'
  | 'provider'
  | 'agent'
  | 'workspace'
  | 'data-source'
  | 'mcp-server'
  | 'user'
  | 'effective';

/**
 * Config policy catalog entry served to tools and UI.
 */
export interface ConfigPolicyCatalogEntry {
  /** Config kind that owns this path. */
  kind: ConfigCatalogKind;
  /** JSON path for the governed field. */
  path: string;
  /** Config layer that owns the field. */
  owner: 'server' | 'workspace' | 'user' | 'request';
  /** Merge policy used by the effective-config resolver. */
  merge: 'replace' | 'deep-merge' | 'append' | 'intersection' | 'deny-wins' | 'min-privilege';
  /** Workspace override rule. */
  workspaceOverride: 'allowed' | 'restrict-only' | 'forbidden';
  /** Future user override rule. */
  userOverride: 'allowed' | 'within-workspace-policy' | 'restrict-only' | 'forbidden';
  /** Request override rule. */
  requestOverride: 'allowed' | 'within-effective-policy' | 'forbidden';
  /** Runtime reload class. */
  reloadClass: 'hot-swappable' | 'session-scoped' | 'restart-required';
  /** Secret handling policy. */
  secretPolicy: 'no-secret' | 'secret-ref-only';
  /** Human-readable entry summary. */
  summary: string;
}
