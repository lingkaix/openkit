import { InlineAlert } from '../../primitives';
import type { TurnWorkspaceChanges } from '../chat/data';

/** What a page may say about collected files, given what Core compared them with. */
export interface FilesComparison {
  /**
   * `changes`: Core compared the files, so status, line counts and the diff are facts.
   * `files-here-now`: Core knows that there is nothing to compare with, so the patch holds the content.
   * `recorded-patch`: this page cannot tell, so the patch may be of either kind and is shown as it is.
   */
  readonly view: 'changes' | 'files-here-now' | 'recorded-patch';
  /** Says what the files were compared with, or why there is no comparison. */
  readonly sentence: string | null;
}

/** The name of the patch, and the text when there is none, for each view. */
export const PATCH_WORDS = {
  changes: { patch: 'diff', none: 'No text diff was recorded.' },
  'files-here-now': { patch: 'content', none: 'No text content was recorded.' },
  'recorded-patch': { patch: 'recorded patch', none: 'No patch was recorded.' },
} as const satisfies Record<FilesComparison['view'], { patch: string; none: string }>;

/** The one rule for the scope of a comparison. A scope that this page does not know allows no claim. */
export function filesComparison(
  scope: TurnWorkspaceChanges['comparisonScope'] | 'unreadable' | undefined
): FilesComparison {
  switch (scope) {
    case 'since_last_accepted':
      return { view: 'changes', sentence: 'Changes since the last accepted state.' };
    case 'since_work_start':
      return { view: 'changes', sentence: 'Changes since the start of the work (Git).' };
    case 'accepted_before_restore':
      return {
        view: 'changes',
        sentence:
          'Changes since the state that was accepted before the restore. The diff shows a modified file in full, and the line counts cover new files only.',
      };
    // A review without a record of its collection. Its own status is all that was ever recorded.
    case null:
    case undefined:
      return { view: 'changes', sentence: null };
    case 'accepted_unknown':
      return {
        view: 'files-here-now',
        sentence:
          'After a restore, OpenKit does not know which files were accepted before. So it cannot say which of them are new and which files are gone.',
      };
    default:
      return {
        view: 'recorded-patch',
        sentence:
          'OpenKit cannot say here what these files were compared with, so it does not say what is new.',
      };
  }
}

/** The sentence of a comparison. When the page cannot tell, a person can have it read again. */
export function ComparisonNote({
  comparison: { view, sentence },
  onRetry,
  className = 'text-xs text-fg-muted',
}: {
  comparison: FilesComparison;
  onRetry: () => void;
  className?: string;
}) {
  if (!sentence) return null;
  if (view === 'recorded-patch')
    return <InlineAlert variant="notice" message={sentence} onRetry={onRetry} />;
  return <p className={className}>{sentence}</p>;
}

/** "3 files here now": the only number that is true without a comparison. */
export const filesHereNowLabel = (count: number): string =>
  `${count} ${count === 1 ? 'file' : 'files'} here now`;

/**
 * Reads the files out of a patch against an empty directory. There each line of a file is an added
 * line, so without the signs the patch is the content of the files.
 */
export function filesOfPatch(patch: string): { path: string; text: string | null }[] {
  const files: { path: string; text: string | null }[] = [];
  const lines = patch.split('\n');
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at] ?? '';
    const file = files.at(-1);
    const hunk = /^@@ -\d+(?:,\d+)? \+\d+(?:,(\d+))? @@/.exec(line);
    if (line.startsWith('diff --git ')) {
      // Both halves name the same path: `a/<path> b/<path>`, each in quotes when Git quotes it.
      const names = line.slice('diff --git '.length);
      const name = names.slice(0, (names.length - 1) / 2);
      files.push({ path: name.replace(/^"?a\//, '').replace(/"$/, ''), text: '' });
    } else if (file && hunk) {
      const text = lines.slice(at + 1, at + 1 + Number(hunk[1] ?? 1));
      file.text = (file.text ?? '') + text.map((row) => `${row.slice(1)}\n`).join('');
      at += text.length;
    } else if (file && /^(Binary files |GIT binary patch)/.test(line)) file.text = null;
  }
  return files;
}

/** The content of the files here now. It has no signs of a diff, because nothing says what is new. */
export function FilesHereNow({ patch }: { patch: string }) {
  return (
    <ul className="flex min-w-0 flex-col gap-3" aria-label="Content of the files here now">
      {filesOfPatch(patch).map(({ path, text }) => (
        <li key={path} className="min-w-0">
          <p className="break-all font-mono text-xs font-bold text-fg">{path}</p>
          {text ? (
            <pre className="mt-1 max-w-full overflow-x-auto whitespace-pre font-mono text-xs text-fg">
              {text}
            </pre>
          ) : (
            <p className="mt-1 text-xs text-fg-muted">
              {text === null ? 'Binary file. Its content is not shown.' : 'Empty file.'}
            </p>
          )}
        </li>
      ))}
    </ul>
  );
}
