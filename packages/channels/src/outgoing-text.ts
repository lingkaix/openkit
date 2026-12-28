import type { ChannelSend } from '@openkit/protocol/channel';

type Content = Pick<ChannelSend, 'text' | 'link'>;

/** Keep the entire fixed sentence, including any code. A link costs one line break. */
export function notice(text: string, link: string | null, limit: number): Content {
  const length = Array.from(text).length;
  if (length > 160) throw new Error('Channel notice exceeds the minimum program limit');
  return { text, link: link && length + 1 + Array.from(link).length <= limit ? link : null };
}

/** An agent answer can be shortened. A destination cannot. */
export function answer(text: string, link: string | null, limit: number): Content {
  const letters = Array.from(text);
  const room = link ? limit - 1 - Array.from(link).length : limit;
  if (letters.length <= room) return { text, link };
  if (link && room >= 81) return { text: `${letters.slice(0, room - 1).join('')}…`, link };
  if (letters.length <= limit) return { text, link: null };
  const suffix = '… The whole answer is in OpenKit.';
  return { text: letters.slice(0, limit - suffix.length).join('') + suffix, link: null };
}
