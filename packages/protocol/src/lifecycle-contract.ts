/**
 * Frozen OpenKit core target lifecycle contract v3.1 (19 objects, 50 states, 70 transitions; no T8).
 *
 * Owned by Contracts (P01). Every durable state mutation across the 19 core objects checks its
 * owner module and directed edge against this table before committing on its single commit path.
 */

export type CoreOwnerModuleId =
  | 'Files'
  | 'Identity'
  | 'Policy'
  | 'History'
  | 'Hosts'
  | 'Execution'
  | 'Workspace'
  | 'Vault'
  | 'Knowledge'
  | 'Gateway'
  | 'Channels'
  | 'Supply'
  | 'Light Apps'
  | 'Entry';

export type CoreObjectName =
  | 'Workspace'
  | 'Host'
  | 'Sandbox'
  | 'SandboxParticipant'
  | 'Volume'
  | 'Agent'
  | 'Turn'
  | 'Item'
  | 'Gate'
  | 'Task'
  | 'Goal'
  | 'Thread'
  | 'Delta'
  | 'Blob'
  | 'Artifact'
  | 'KnowledgePage'
  | 'Membership'
  | 'Policy'
  | 'VaultSecret';

export type LifecycleEdgeId =
  | 'W1'
  | 'W2'
  | 'W3'
  | 'W4'
  | 'W5'
  | 'W6'
  | 'W7'
  | 'W8'
  | 'W9'
  | 'H1'
  | 'H2'
  | 'H3'
  | 'H4'
  | 'S1'
  | 'S2'
  | 'S3'
  | 'S4'
  | 'S5'
  | 'S6'
  | 'S7'
  | 'S8'
  | 'S9'
  | 'S10'
  | 'S11'
  | 'S12'
  | 'S13'
  | 'V1'
  | 'V2'
  | 'V3'
  | 'V4'
  | 'V5'
  | 'V6'
  | 'V7'
  | 'V8'
  | 'A1'
  | 'A2'
  | 'A3'
  | 'A4'
  | 'T1'
  | 'T2'
  | 'T3'
  | 'T4'
  | 'T5'
  | 'T6'
  | 'T7'
  | 'T9'
  | 'T10'
  | 'T11'
  | 'T12'
  | 'T13'
  | 'I1'
  | 'I2'
  | 'G_1'
  | 'G_2'
  | 'K1'
  | 'K2'
  | 'K3'
  | 'K4'
  | 'K5'
  | 'K6'
  | 'K7'
  | 'G1_'
  | 'G2_'
  | 'G3_'
  | 'G4_'
  | 'G5_'
  | 'G6_'
  | 'G7_'
  | 'J1'
  | 'J2';

export type CoreProtocolId = 'P1' | 'P2' | 'P3' | 'P4' | 'L0' | 'none';

export type CorePremiseId = 'PM1' | 'PM2' | 'PM3' | 'PM4' | 'PM5' | 'PM6' | 'PM7' | 'PM8' | 'PM9';

export interface CoreObjectContract {
  readonly name: CoreObjectName;
  readonly store: string;
  readonly conceptualOwner: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly authorizationModule?: 'Policy';
  readonly states: readonly string[];
  readonly terminal: readonly string[];
  readonly transitions: readonly LifecycleEdgeId[];
  readonly fields?: readonly string[];
}

export interface LifecycleEdgeContract {
  readonly id: LifecycleEdgeId;
  readonly object: CoreObjectName;
  readonly from: string;
  readonly to: string;
  readonly writer: string;
  readonly ownerModule: CoreOwnerModuleId;
  readonly protocol: CoreProtocolId;
  readonly premises: readonly CorePremiseId[];
}

export const LIFECYCLE_CONTRACT_VERSION = 'v3.1' as const;

export const LIFECYCLE_CONTRACT_COUNTS = Object.freeze({
  objects: 19,
  lifecycle_objects: 11,
  non_lifecycle_objects: 8,
  states: 50,
  non_terminal_states: 31,
  terminal_states: 19,
  transitions: 70,
  protocols: 5,
  premises: 9,
} as const);

export const CORE_OBJECT_OWNER_MODULES: Readonly<Record<CoreObjectName, CoreOwnerModuleId>> =
  Object.freeze({
    Workspace: 'Workspace',
    Host: 'Hosts',
    Sandbox: 'Execution',
    SandboxParticipant: 'Execution',
    Volume: 'Execution',
    Agent: 'History',
    Turn: 'History',
    Item: 'History',
    Gate: 'History',
    Task: 'History',
    Goal: 'History',
    Thread: 'History',
    Delta: 'History',
    Blob: 'Files',
    Artifact: 'History',
    KnowledgePage: 'Knowledge',
    Membership: 'Identity',
    Policy: 'Policy',
    VaultSecret: 'Vault',
  } as const);

export const CORE_OBJECT_CONTRACTS: readonly CoreObjectContract[] = Object.freeze([
  {
    name: 'Workspace',
    store: 'Deployment DB',
    conceptualOwner: 'Core Instance Manager',
    ownerModule: 'Workspace',
    states: ['Restoring', 'Active', 'Archiving', 'Archived', 'Deleted'],
    terminal: ['Deleted'],
    transitions: ['W1', 'W2', 'W3', 'W4', 'W5', 'W6', 'W7', 'W8', 'W9'],
  },
  {
    name: 'Host',
    store: 'Deployment DB',
    conceptualOwner: 'Core Compute Manager',
    ownerModule: 'Hosts',
    states: ['Online', 'Unreachable', 'Fenced'],
    terminal: ['Fenced'],
    transitions: ['H1', 'H2', 'H3', 'H4'],
  },
  {
    name: 'Sandbox',
    store: 'Deployment DB',
    conceptualOwner: 'Core Compute Manager',
    ownerModule: 'Execution',
    states: ['Allocating', 'Ready', 'InUse', 'Stopping', 'Lost', 'Stopped'],
    terminal: ['Stopped'],
    transitions: ['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7', 'S8', 'S9', 'S10', 'S11', 'S12', 'S13'],
  },
  {
    name: 'SandboxParticipant',
    store: 'Deployment DB',
    conceptualOwner: 'Core Compute Manager',
    ownerModule: 'Execution',
    states: ['Claimed', 'Closing', 'Disposed'],
    terminal: ['Disposed'],
    transitions: ['J1', 'J2'],
  },
  {
    name: 'Volume',
    store: 'Deployment DB',
    conceptualOwner: 'Core Compute Manager',
    ownerModule: 'Execution',
    states: ['Ready', 'Attached', 'Deleting', 'Deleted', 'Lost'],
    terminal: ['Deleted', 'Lost'],
    transitions: ['V1', 'V2', 'V3', 'V4', 'V5', 'V6', 'V7', 'V8'],
  },
  {
    name: 'Agent',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: ['Active', 'Stopping', 'Stopped'],
    terminal: [],
    transitions: ['A1', 'A2', 'A3', 'A4'],
  },
  {
    name: 'Turn',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: ['Queued', 'Running', 'Waiting', 'Cancelling', 'Completed', 'Failed', 'Cancelled'],
    terminal: ['Completed', 'Failed', 'Cancelled'],
    transitions: ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T9', 'T10', 'T11', 'T12', 'T13'],
  },
  {
    name: 'Item',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: ['Open', 'Complete', 'Incomplete'],
    terminal: ['Complete', 'Incomplete'],
    transitions: ['I1', 'I2'],
  },
  {
    name: 'Gate',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Authority',
    ownerModule: 'History',
    authorizationModule: 'Policy',
    states: ['Pending', 'Approved', 'Denied'],
    terminal: ['Approved', 'Denied'],
    transitions: ['G_1', 'G_2'],
  },
  {
    name: 'Task',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: ['Blocked', 'Active', 'Stopping', 'Completed', 'Failed', 'Cancelled'],
    terminal: ['Completed', 'Failed', 'Cancelled'],
    transitions: ['K1', 'K2', 'K3', 'K4', 'K5', 'K6', 'K7'],
  },
  {
    name: 'Goal',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: ['Blocked', 'Active', 'Stopping', 'Completed', 'Failed', 'Cancelled'],
    terminal: ['Completed', 'Failed', 'Cancelled'],
    transitions: ['G1_', 'G2_', 'G3_', 'G4_', 'G5_', 'G6_', 'G7_'],
  },
  {
    name: 'Thread',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: [],
    terminal: [],
    transitions: [],
    fields: ['harness_kind', 'session_ref', 'current_run'],
  },
  {
    name: 'Delta',
    store: 'Core Stream Buffer + Workspace DB Checkpoint',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: [],
    terminal: [],
    transitions: [],
  },
  {
    name: 'Blob',
    store: 'Local Disk Blob Store',
    conceptualOwner: 'Core Blob Store',
    ownerModule: 'Files',
    states: [],
    terminal: [],
    transitions: [],
  },
  {
    name: 'Artifact',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'History',
    states: [],
    terminal: [],
    transitions: [],
  },
  {
    name: 'KnowledgePage',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Runtime',
    ownerModule: 'Knowledge',
    states: [],
    terminal: [],
    transitions: [],
  },
  {
    name: 'Membership',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Authority',
    ownerModule: 'Identity',
    states: [],
    terminal: [],
    transitions: [],
  },
  {
    name: 'Policy',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Authority',
    ownerModule: 'Policy',
    states: [],
    terminal: [],
    transitions: [],
  },
  {
    name: 'VaultSecret',
    store: 'Workspace DB',
    conceptualOwner: 'Core Workspace Authority',
    ownerModule: 'Vault',
    states: [],
    terminal: [],
    transitions: [],
  },
]);

export const LIFECYCLE_EDGE_CONTRACTS: readonly LifecycleEdgeContract[] = Object.freeze([
  {
    id: 'W1',
    object: 'Workspace',
    from: 'Restoring',
    to: 'Active',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3', 'PM7', 'PM8', 'PM9'],
  },
  {
    id: 'W2',
    object: 'Workspace',
    from: 'Restoring',
    to: 'Archived',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3', 'PM9'],
  },
  {
    id: 'W3',
    object: 'Workspace',
    from: 'Restoring',
    to: 'Deleted',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3', 'PM9'],
  },
  {
    id: 'W4',
    object: 'Workspace',
    from: 'Active',
    to: 'Archiving',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'W5',
    object: 'Workspace',
    from: 'Archiving',
    to: 'Archived',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7'],
  },
  {
    id: 'W6',
    object: 'Workspace',
    from: 'Archived',
    to: 'Active',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2'],
  },
  {
    id: 'W7',
    object: 'Workspace',
    from: 'Archived',
    to: 'Restoring',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3'],
  },
  {
    id: 'W8',
    object: 'Workspace',
    from: 'Archived',
    to: 'Deleted',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3', 'PM6'],
  },
  {
    id: 'W9',
    object: 'Workspace',
    from: 'Archiving',
    to: 'Active',
    writer: 'Core Instance Manager',
    ownerModule: 'Workspace',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4'],
  },
  {
    id: 'H1',
    object: 'Host',
    from: 'Online',
    to: 'Unreachable',
    writer: 'Core Compute Manager',
    ownerModule: 'Hosts',
    protocol: 'P1',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'H2',
    object: 'Host',
    from: 'Unreachable',
    to: 'Online',
    writer: 'Core Compute Manager',
    ownerModule: 'Hosts',
    protocol: 'P1',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
  {
    id: 'H3',
    object: 'Host',
    from: 'Online',
    to: 'Fenced',
    writer: 'Core Compute Manager',
    ownerModule: 'Hosts',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7'],
  },
  {
    id: 'H4',
    object: 'Host',
    from: 'Unreachable',
    to: 'Fenced',
    writer: 'Core Compute Manager',
    ownerModule: 'Hosts',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7'],
  },
  {
    id: 'S1',
    object: 'Sandbox',
    from: 'Allocating',
    to: 'Ready',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
  {
    id: 'S2',
    object: 'Sandbox',
    from: 'Allocating',
    to: 'Stopping',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S3',
    object: 'Sandbox',
    from: 'Allocating',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P1',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S4',
    object: 'Sandbox',
    from: 'Ready',
    to: 'InUse',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7'],
  },
  {
    id: 'S5',
    object: 'Sandbox',
    from: 'InUse',
    to: 'Ready',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
  {
    id: 'S6',
    object: 'Sandbox',
    from: 'Ready',
    to: 'Stopping',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S7',
    object: 'Sandbox',
    from: 'InUse',
    to: 'Stopping',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S8',
    object: 'Sandbox',
    from: 'Ready',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P1',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S9',
    object: 'Sandbox',
    from: 'InUse',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P1',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S10',
    object: 'Sandbox',
    from: 'Stopping',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S11',
    object: 'Sandbox',
    from: 'Lost',
    to: 'Stopping',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'S12',
    object: 'Sandbox',
    from: 'Stopping',
    to: 'Stopped',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7'],
  },
  {
    id: 'S13',
    object: 'Sandbox',
    from: 'Lost',
    to: 'Stopped',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7'],
  },
  {
    id: 'V1',
    object: 'Volume',
    from: 'Ready',
    to: 'Attached',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM6', 'PM7'],
  },
  {
    id: 'V2',
    object: 'Volume',
    from: 'Attached',
    to: 'Ready',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM6', 'PM7'],
  },
  {
    id: 'V3',
    object: 'Volume',
    from: 'Attached',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM6', 'PM7'],
  },
  {
    id: 'V4',
    object: 'Volume',
    from: 'Ready',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P1',
    premises: ['PM1', 'PM2', 'PM4', 'PM6'],
  },
  {
    id: 'V5',
    object: 'Volume',
    from: 'Ready',
    to: 'Deleting',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM6', 'PM9'],
  },
  {
    id: 'V6',
    object: 'Volume',
    from: 'Ready',
    to: 'Deleted',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM6'],
  },
  {
    id: 'V7',
    object: 'Volume',
    from: 'Deleting',
    to: 'Deleted',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM6'],
  },
  {
    id: 'V8',
    object: 'Volume',
    from: 'Deleting',
    to: 'Lost',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM6', 'PM9'],
  },
  {
    id: 'A1',
    object: 'Agent',
    from: 'Active',
    to: 'Stopped',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'A2',
    object: 'Agent',
    from: 'Active',
    to: 'Stopping',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'A3',
    object: 'Agent',
    from: 'Stopping',
    to: 'Stopped',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'A4',
    object: 'Agent',
    from: 'Stopped',
    to: 'Active',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'T1',
    object: 'Turn',
    from: 'Queued',
    to: 'Running',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
  {
    id: 'T2',
    object: 'Turn',
    from: 'Queued',
    to: 'Failed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
  {
    id: 'T3',
    object: 'Turn',
    from: 'Queued',
    to: 'Cancelled',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'T4',
    object: 'Turn',
    from: 'Running',
    to: 'Waiting',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'T5',
    object: 'Turn',
    from: 'Waiting',
    to: 'Queued',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'T6',
    object: 'Turn',
    from: 'Waiting',
    to: 'Failed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'T7',
    object: 'Turn',
    from: 'Waiting',
    to: 'Cancelled',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'T9',
    object: 'Turn',
    from: 'Running',
    to: 'Completed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM5', 'PM7'],
  },
  {
    id: 'T10',
    object: 'Turn',
    from: 'Running',
    to: 'Failed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'P4',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM8', 'PM9'],
  },
  {
    id: 'T11',
    object: 'Turn',
    from: 'Running',
    to: 'Cancelled',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM5', 'PM7', 'PM8'],
  },
  {
    id: 'T12',
    object: 'Turn',
    from: 'Running',
    to: 'Cancelling',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'P3',
    premises: ['PM1', 'PM2', 'PM4', 'PM7', 'PM8', 'PM9'],
  },
  {
    id: 'T13',
    object: 'Turn',
    from: 'Cancelling',
    to: 'Cancelled',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'P3',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM8', 'PM9'],
  },
  {
    id: 'I1',
    object: 'Item',
    from: 'Open',
    to: 'Complete',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3', 'PM7', 'PM8'],
  },
  {
    id: 'I2',
    object: 'Item',
    from: 'Open',
    to: 'Incomplete',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'P4',
    premises: ['PM1', 'PM2', 'PM3', 'PM4', 'PM7', 'PM8', 'PM9'],
  },
  {
    id: 'G_1',
    object: 'Gate',
    from: 'Pending',
    to: 'Approved',
    writer: 'Core Workspace Authority',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM3', 'PM9'],
  },
  {
    id: 'G_2',
    object: 'Gate',
    from: 'Pending',
    to: 'Denied',
    writer: 'Core Workspace Authority',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM9'],
  },
  {
    id: 'K1',
    object: 'Task',
    from: 'Blocked',
    to: 'Active',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'K2',
    object: 'Task',
    from: 'Active',
    to: 'Blocked',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'K3',
    object: 'Task',
    from: 'Active',
    to: 'Stopping',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'K4',
    object: 'Task',
    from: 'Blocked',
    to: 'Stopping',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'K5',
    object: 'Task',
    from: 'Stopping',
    to: 'Completed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7'],
  },
  {
    id: 'K6',
    object: 'Task',
    from: 'Stopping',
    to: 'Failed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7', 'PM9'],
  },
  {
    id: 'K7',
    object: 'Task',
    from: 'Stopping',
    to: 'Cancelled',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'L0',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM7'],
  },
  {
    id: 'G1_',
    object: 'Goal',
    from: 'Blocked',
    to: 'Active',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'G2_',
    object: 'Goal',
    from: 'Active',
    to: 'Blocked',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'G3_',
    object: 'Goal',
    from: 'Active',
    to: 'Stopping',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'G4_',
    object: 'Goal',
    from: 'Blocked',
    to: 'Stopping',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7', 'PM9'],
  },
  {
    id: 'G5_',
    object: 'Goal',
    from: 'Stopping',
    to: 'Completed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'G6_',
    object: 'Goal',
    from: 'Stopping',
    to: 'Failed',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM4', 'PM7', 'PM9'],
  },
  {
    id: 'G7_',
    object: 'Goal',
    from: 'Stopping',
    to: 'Cancelled',
    writer: 'Core Workspace Runtime',
    ownerModule: 'History',
    protocol: 'none',
    premises: ['PM1', 'PM2', 'PM7'],
  },
  {
    id: 'J1',
    object: 'SandboxParticipant',
    from: 'Claimed',
    to: 'Closing',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
  {
    id: 'J2',
    object: 'SandboxParticipant',
    from: 'Closing',
    to: 'Disposed',
    writer: 'Core Compute Manager',
    ownerModule: 'Execution',
    protocol: 'P2',
    premises: ['PM1', 'PM2', 'PM4', 'PM5', 'PM6', 'PM7', 'PM9'],
  },
]);

const OBJECT_MAP: ReadonlyMap<CoreObjectName, CoreObjectContract> = new Map(
  CORE_OBJECT_CONTRACTS.map((entry) => [entry.name, entry])
);

const EDGE_MAP: ReadonlyMap<string, LifecycleEdgeContract> = new Map(
  LIFECYCLE_EDGE_CONTRACTS.map((entry) => [entry.id, entry])
);

/** Returns the frozen v3.1 contract for one of the 19 core objects. */
export function getCoreObjectContract(object: CoreObjectName): CoreObjectContract {
  const found = OBJECT_MAP.get(object);
  if (!found) {
    throw new Error(`Contracts: unknown core object ${String(object)}.`);
  }
  return found;
}

/** Returns the single module-map owner module for one of the 19 core objects. */
export function requireCoreObjectOwnerModule(object: CoreObjectName): CoreOwnerModuleId {
  return getCoreObjectContract(object).ownerModule;
}

/** Looks up a directed transition edge in the 70-edge v3.1 table (T8 does not exist). */
export function getLifecycleEdgeContract(edgeId: string): LifecycleEdgeContract | undefined {
  return EDGE_MAP.get(edgeId);
}

/** Requires a known transition edge from the 70-edge v3.1 table. */
export function requireLifecycleEdgeContract(
  edgeId: LifecycleEdgeId | string
): LifecycleEdgeContract {
  const edge = EDGE_MAP.get(edgeId);
  if (!edge) {
    throw new Error(`Contracts: unknown or removed lifecycle transition edge ${edgeId}.`);
  }
  return edge;
}
