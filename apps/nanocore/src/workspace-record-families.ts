import { agentsCopy } from './agents/agents-copy.js';
import { membershipCopy } from './auth/membership-copy.js';
import { gatewayCopy } from './capability/gateway-copy.js';
import { supplyCopy } from './catalog/supply-copy.js';
import { evaluationCopy } from './evaluation/evaluation-copy.js';
import { lightAppsCopy } from './generative-kernel/light-apps-copy.js';
import { knowledgeCopy } from './knowledge/knowledge-copy.js';
import { policyCopy } from './policy/policy-copy.js';
import { executionCopy } from './runtime/execution-copy.js';
import { historyCopy } from './runtime/history-copy.js';
import { filesCopy } from './storage/files-copy.js';
import type { WorkspaceRecords } from './storage/workspace-copy.js';
import { settingsCopy } from './storage/workspace-settings-copy.js';
import { vaultCopy } from './vault/vault-copy.js';

/** Everything that a Workspace keeps, each part with the owner that can read it. */
export const WORKSPACE_RECORDS: readonly WorkspaceRecords[] = [
  ...settingsCopy,
  ...membershipCopy,
  ...historyCopy,
  ...evaluationCopy,
  ...executionCopy,
  ...filesCopy,
  ...knowledgeCopy,
  ...agentsCopy,
  ...supplyCopy,
  ...lightAppsCopy,
  ...policyCopy,
  ...vaultCopy,
  ...gatewayCopy,
];
