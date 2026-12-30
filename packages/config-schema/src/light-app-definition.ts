import { z } from 'zod';

const definitionMaxBytes = 256 * 1024;

/** Nonempty Light App definition text, bounded by its encoded UTF-8 size. */
export const LightAppDefinitionJsonSchema = z
  .string()
  .min(1)
  .max(definitionMaxBytes)
  .refine(
    (value) => new TextEncoder().encode(value).length <= definitionMaxBytes,
    'Light App definition exceeds the 256 KiB UTF-8 limit.'
  );
