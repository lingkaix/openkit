/** An ordinary diff: a line that was removed, lines that stay, and a file that is gone. */
export const ORDINARY_DIFF = [
  'diff --git a/docs/plan.md b/docs/plan.md',
  '--- a/docs/plan.md',
  '+++ b/docs/plan.md',
  '@@ -1,3 +1,3 @@',
  ' first',
  '-old line',
  '+new line',
  ' last',
  'diff --git a/docs/gone.md b/docs/gone.md',
  'deleted file mode 100644',
  '--- a/docs/gone.md',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  '',
].join('\n');

/** The paths that Core records beside `ORDINARY_DIFF`. */
export const ORDINARY_DIFF_PATHS = [
  { path: 'docs/plan.md', status: 'modified' as const, binary: false },
  { path: 'docs/gone.md', status: 'deleted' as const, binary: false },
];
