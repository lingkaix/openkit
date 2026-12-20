/** Both App browser admission and Better Auth use the published loopback origin. */
export function loopbackAppServer(port) {
  if (!/^[0-9]+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error('The published App port must be between 1 and 65535.');
  return { publicBaseUrl: new URL(`http://127.0.0.1:${port}`).origin };
}
