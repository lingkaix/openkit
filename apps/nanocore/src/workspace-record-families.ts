import { membershipCopy } from './auth/membership-copy.js';
import { gatewayCopy } from './capability/gateway-copy.js';
import { supplyCopy } from './catalog/supply-copy.js';
import { channelCopy } from './composition/channel-copy.js';
import { configCopy } from './config/config-copy.js';
import { evaluationCopy } from './evaluation/evaluation-copy.js';
import { filesCopy } from './files/files-copy.js';
import { lightAppsCopy } from './generative-kernel/light-apps-copy.js';
import { historyCopy } from './history/history-copy.js';
import { knowledgeCopy } from './knowledge/knowledge-copy.js';
import { policyCopy } from './policy/policy-copy.js';
import { executionCopy } from './runtime/execution-copy.js';
import type { WorkspaceRecords } from './storage/workspace-copy.js';
import { vaultCopy } from './vault/vault-copy.js';
import { settingsCopy } from './workspace/workspace-settings-copy.js';

/** Everything that a Workspace keeps, each part with the owner that can read it. */
export const WORKSPACE_RECORDS: readonly WorkspaceRecords[] = [
  ...settingsCopy,
  ...configCopy,
  ...membershipCopy,
  ...historyCopy,
  ...evaluationCopy,
  ...executionCopy,
  ...filesCopy,
  ...knowledgeCopy,
  ...supplyCopy,
  ...lightAppsCopy,
  ...policyCopy,
  ...vaultCopy,
  ...gatewayCopy,
  ...channelCopy,
];
