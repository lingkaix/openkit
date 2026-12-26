export function createSmokeSession(
  harness: { handle(command: unknown): unknown },
  runtime: string,
  scope: { launchId: string; threadId: string; workspaceId: string },
  openAllowanceMs: number
): {
  open(): unknown;
  inspect(): unknown;
  close(): unknown;
};
