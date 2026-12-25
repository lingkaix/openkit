/**
 * Vitest reporter that prints the errors of a run that belong to no case, including their cause
 * chain. The TAP, JSON and blob reporters leave them out, so a run without a failed case would
 * fail and give no reason.
 */
function formatEntry(error) {
  const header = [error.name, error.message].filter(Boolean).join(': ');
  if (typeof error.stack === 'string' && error.stack.length > 0) {
    return error.message && !error.stack.includes(error.message)
      ? `${header}\n${error.stack}`
      : error.stack;
  }
  return header || String(error);
}

function describeError(error, seen = new Set()) {
  if (error == null || typeof error !== 'object') return String(error);
  if (seen.has(error)) return '[Circular]';
  seen.add(error);
  const lines = [formatEntry(error)];
  if (typeof error.VITEST_TEST_PATH === 'string')
    lines.push(`Test file: ${error.VITEST_TEST_PATH}`);
  if (typeof error.VITEST_TEST_NAME === 'string')
    lines.push(`Last test: ${error.VITEST_TEST_NAME}`);
  if ('cause' in error && error.cause !== undefined)
    lines.push(`Caused by: ${describeError(error.cause, seen)}`);
  if (Array.isArray(error.errors)) {
    for (const inner of error.errors) lines.push(`Error item: ${describeError(inner, seen)}`);
  }
  return lines.join('\n');
}

export default class VitestRunErrors {
  onTestRunEnd(_modules, errors) {
    for (const error of errors)
      console.error(`Error of the test run, outside every case: ${describeError(error)}`);
  }
}
