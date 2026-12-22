import { Buffer } from 'node:buffer';
import { z } from 'zod';

const position = {
  threadId: z.string(),
  side: z.enum(['before', 'after']),
  boundary: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
};
const TimelineCursorSchema = z.discriminatedUnion('view', [
  z.strictObject({ view: z.literal('runs'), ...position, limit: z.number().int().min(1).max(31) }),
  z.strictObject({
    view: z.literal('items'),
    ...position,
    turnId: z.string(),
    placement: z.enum(['all', 'narrative', 'step']),
    limit: z.number().int().min(1).max(50),
  }),
]);

/** Where a page of a timeline continues. It names a position and gives no authority. */
export type TimelineCursor = z.infer<typeof TimelineCursorSchema>;

/** Writes the opaque text of a cursor. */
export function encodeCursor(cursor: TimelineCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

/** Reads a cursor of one Thread, or null when the text is not one. */
export function decodeCursor(text: string, threadId: string): TimelineCursor | null {
  try {
    const cursor = TimelineCursorSchema.parse(
      JSON.parse(Buffer.from(text, 'base64url').toString('utf8'))
    );
    return cursor.threadId === threadId ? cursor : null;
  } catch {
    return null;
  }
}
