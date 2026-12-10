/**
 * Restricted two-operation byte subpath for the guest Worker Shim credential helper
 * (`m3-minimal.md` P02/P19 & K5). Exposes no StorageService, SQLite, or Policy surface.
 */
export { createPrivateTree, removePrivateTree } from './local.js';
