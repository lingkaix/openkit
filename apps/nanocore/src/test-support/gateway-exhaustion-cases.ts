/** Round 2 wire oracle: only an exhausted attempt contributes a public closed kind. */
export const publicCauseCases = [
  { name: 'retryable rate final', kind: 'rate_limited', text: 'rate limit exceeded', attempts: 4 },
  {
    name: 'retryable unavailable final',
    kind: 'provider_unavailable',
    text: '503 Service Unavailable',
    attempts: 4,
  },
  {
    name: 'auth final',
    kind: 'auth_rejected',
    text: 'invalid_api_key',
    attempts: 1,
  },
  {
    name: 'quota final',
    kind: 'quota_exhausted',
    text: 'usage_limit_reached: Usage limit reached',
    attempts: 1,
  },
  { name: 'no available member', kind: undefined, text: '', attempts: 0 },
  {
    name: 'failover disabled auth',
    kind: 'auth_rejected',
    text: 'invalid_api_key',
    attempts: 1,
    disabled: true,
  },
  {
    name: 'failover disabled rate',
    kind: 'rate_limited',
    text: 'rate limit exceeded',
    attempts: 4,
    disabled: true,
  },
  {
    name: 'request-terminal context',
    kind: 'context_overflow',
    text: 'Your input exceeds the context window of this model',
    attempts: 1,
  },
] as const;
