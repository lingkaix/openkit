import { registerServiceRoutes } from '../service-routes.js';
import type { CoreModule, CoreServices } from './core-module.js';

/** Entry: health and service metadata. */
export function createEntryModule({ mode }: CoreServices): CoreModule {
  return {
    owner: 'Entry',
    routes: (app) => registerServiceRoutes({ app, mode }),
  };
}
