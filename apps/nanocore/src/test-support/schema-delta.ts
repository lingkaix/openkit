/** Observes structured delta facts without prescribing an unowned error-envelope field name. */
export function schemaDeltaObjects(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(schemaDeltaObjects);
  if (!value || typeof value !== 'object') return [];
  const row = value as Record<string, unknown>;
  return [row, ...Object.values(row).flatMap(schemaDeltaObjects)];
}

/** Observes exact scalar identities in an error delta; message substrings do not qualify. */
export function schemaDeltaScalars(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(schemaDeltaScalars);
  if (value && typeof value === 'object') return Object.values(value).flatMap(schemaDeltaScalars);
  return [value];
}
