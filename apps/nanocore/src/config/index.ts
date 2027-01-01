/**
 * Public entry of the Configuration module for scoped revision operations (m2-authority-1227).
 *
 * Exposes the typed kind registration contract, internal registry, revision service, and Storage
 * Worker bundle builder without importing Policy or any other registered kind.
 */
export { parseStrictConfigJsonc } from './config-spine-contract.js';
export {
  type ConfigurationRevisionKind,
  type ConfigurationRevisionRegistry,
  type ConfigurationRevisionService,
  computeReviewContextDigest,
  createConfigurationRevisionRegistry,
  createConfigurationRevisionService,
  createKindRevisionStorageOperations,
  defineConfigurationRevisionKind,
  type OfflineApplyConfirmation,
  type RegisteredConfigurationRevisionKind,
  type RevisionCompareResult,
  type RevisionExportResult,
  type RevisionGenerationContext,
  type RevisionHistoryPage,
  type RevisionHistoryPageInput,
  type RevisionInitializeResult,
  type RevisionInitialProvenance,
  type RevisionOrigin,
  type RevisionPreviewResult,
  type RevisionPublicationProvenance,
  type RevisionPublishResult,
  type RevisionRequestInspection,
  type RevisionScope,
  type StoredRevisionRecord,
} from './configuration-revisions.js';
