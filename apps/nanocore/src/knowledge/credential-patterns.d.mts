export const CREDENTIAL_PATTERN: RegExp;

export function findCredentialForms(text: string): readonly { line: number; pattern: string }[];
