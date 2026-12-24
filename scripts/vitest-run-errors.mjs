/**
 * Vitest reporter that prints the errors of a run that belong to no case. The TAP, JSON and blob
 * reporters leave them out, so a run without a failed case would fail and give no reason.
 */
export default class VitestRunErrors {
  onTestRunEnd(_modules, errors) {
    for (const error of errors)
      console.error(`Error of the test run, outside every case: ${error.stack ?? error.message}`);
  }
}
