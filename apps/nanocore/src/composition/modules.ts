import type { CoreModule, CoreServices } from './core-module.js';
import { createEntryModule } from './entry.js';
import { createHistoryModule } from './history.js';
import { createHostsModule } from './hosts.js';
import { createIdentityModule } from './identity.js';
import { createPolicyModule } from './policy.js';
import { createVaultModule } from './vault.js';
import { createWorkspaceModule } from './workspace.js';

/**
 * Creates the owner modules in dependency order.
 *
 * Each owner has one file here. A module that needs a live object of another one receives it as an
 * argument, so its creator is above it in this list.
 */
export function createModules(services: CoreServices): readonly CoreModule[] {
  return [
    createIdentityModule(services),
    createWorkspaceModule(services),
    createPolicyModule(services),
    createVaultModule(services),
    createHistoryModule(services),
    createHostsModule(services),
    createEntryModule(services),
  ];
}
