/** Only fixed reasons from a bundled program can stop automatic starts across a restart. */
export function terminalProblem(program: string, text: string) {
  return (
    program === 'discord' &&
    (text === 'login refused' ||
      text === 'Discord gave an unknown address' ||
      /^Discord closed for good with code 401[0-4]$/u.test(text))
  );
}
