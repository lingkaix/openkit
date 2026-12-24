import { NON_API_EXPOSURE_DEFINITIONS } from '@openkit/app-api-schemas';
import type { SwitchableRoute } from '@openkit/protocol/operations';
import type { OperationAdmissionOwner } from './operation-admission.js';
import { OperationError } from './operation-error.js';
import { PolicyInterception } from './policy/interception.js';

type ExposureOwner = Pick<OperationAdmissionOwner, 'dataRoot' | 'runtimeConfig'>;

const exposureOf = (owner: ExposureOwner, route: SwitchableRoute) => ({
  coreDb: owner,
  policy: owner.runtimeConfig.current().openKitConfig.policy?.mediation,
  exposure: NON_API_EXPOSURE_DEFINITIONS[route].exposure,
});

const turnedOff = () =>
  new OperationError('route_group_unavailable', 'Resource is unavailable.', 403);

/** Tells whether the administrators leave this entry on. */
export const isRouteOn = (owner: ExposureOwner, route: SwitchableRoute): Promise<boolean> =>
  PolicyInterception.isExposureAvailableOffMain(exposureOf(owner, route));

/** Refuses to serve an entry that an administrator turned off. */
export async function requireRouteOn(owner: ExposureOwner, route: SwitchableRoute): Promise<void> {
  if (!(await isRouteOn(owner, route))) throw turnedOff();
}

/** The same inside a call whose authority facts are loaded, so that a switch counts at once. */
export function requireRouteStillOn(owner: ExposureOwner, route: SwitchableRoute): void {
  if (!PolicyInterception.isExposureAvailable(exposureOf(owner, route))) throw turnedOff();
}

/**
 * Stops the start of Core when the table of entries is not what Core serves. Otherwise a new entry
 * could have no owner, and an administrator could turn off an entry that does not exist.
 *
 * @param absent Entries that this deployment does not have.
 */
export function requireServedRoutes(
  routes: readonly { readonly method: string; readonly path: string }[],
  absent: readonly (keyof typeof NON_API_EXPOSURE_DEFINITIONS)[]
): void {
  // The definition of an operation has its own exposure, and its route is made from it.
  const served = new Set(
    routes
      .filter(({ path }) => !path.startsWith('/api/app/'))
      .map(({ method, path }) => `${method} ${path}`)
  );
  const known = new Set<string>(Object.keys(NON_API_EXPOSURE_DEFINITIONS));
  for (const route of absent) known.delete(route);
  const differences = [
    ...[...served].filter((route) => !known.has(route)),
    ...[...known].filter((route) => !served.has(route)),
  ];
  if (differences.length)
    throw new Error(
      `Exposure metadata does not match the served routes: ${differences.join(', ')}`
    );
}
