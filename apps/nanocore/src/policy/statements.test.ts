import type { PolicyBindingV1, PolicyDocumentV1 } from '@openkit/protocol';
import { effectivePolicyStatementDigest, policyDigest } from '@openkit/protocol/digest';
import { describe, expect, it } from 'vitest';
import {
  checkPolicyDocument,
  preparePolicyDocument,
  selectHumanActionConditions,
  selectHumanToolConditions,
  selectPolicyBindings,
  validatePolicyDocument,
} from './statements.js';
import { policyScopeContains } from './workspace-access.js';

const userId = 'usr_00000000-0000-7000-8000-000000000001';
const workspaceId = 'ws_00000000-0000-7000-8000-000000000001';
const threadId = 'th_00000000-0000-7000-8000-000000000001';
const turnId = 'tu_00000000-0000-7000-8000-000000000001';
const principal = { kind: 'human' as const, id: userId };
const scope = {
  subjects: [principal],
  actions: ['tool.use'],
  resources: [{ kind: 'mcp-tool' as const, workspaceId, serverId: 'issues', toolName: 'read' }],
};
const binding = {
  kind: 'binding' as const,
  id: 'review',
  author: principal,
  authority: { kind: 'human' as const, userId },
  authoredAt: '2026-10-18T00:00:00Z',
  scope,
  lifetime: {
    anchor: { owner: { kind: 'workspace' as const, workspaceId }, kind: 'turn', id: turnId },
    uses: 1,
  },
  state: 'active' as const,
  operation: 'mcp.call-tool',
  stage: 'decide' as const,

  mode: 'gate' as const,
  participant: { kind: 'deterministic' as const, id: 'test', version: `sha256:${'1'.repeat(64)}` },

  inputDisclosure: scope,

  order: 0,
  timeoutMs: 100,
  failure: 'escalate-to-human' as const,
  circuit: { failures: 2, recoveryAfterMs: 100 },
};
const document: PolicyDocumentV1 = { schemaVersion: 1, statements: [binding] };
const proposal = {
  operation: 'mcp.call-tool' as const,
  workspaceId,
  capabilityCallId: 'cap_00000000-0000-7000-8000-000000000001',
  resource: {
    kind: 'mcp-tool' as const,
    workspaceId: workspaceId,
    serverId: 'issues',
    toolName: 'read',
  },
  inputReferences: {
    argumentsDigest: `sha256:${'2'.repeat(64)}`,
    catalogRevision: 'catalog-fixture',
    packageSnapshotId: 'package-fixture',
    schemaDigest: null,
  },
  inputAttributes: {},
  subject: {
    principal,
    onBehalfOf: null,
    actor: { kind: 'agent' as const, id: 'worker', responsibleUserId: userId },
    process: { workspaceId, threadId, turnId },
    credentialKind: 'worker-package' as const,
    responsibleHumanId: userId,
  },
};

describe('native Policy statement owner', () => {
  it('admits one exact Server repair grant with an adjustable UTC-day Call limit', () => {
    const server = { owner: { kind: 'server' }, kind: 'server', id: 'server' };
    const grant = {
      id: 'repair-allocation',
      kind: 'permission',
      state: 'active',
      effect: 'allow',
      author: principal,
      authority: { kind: 'human', userId },
      authoredAt: binding.authoredAt,
      scope: {
        subjects: [principal],
        actions: ['repair.model-call'],
        resources: [{ kind: 'container', container: server }],
      },
      lifetime: { anchor: server },
      grant: { kind: 'repair.model-call', scope: 'server', unit: 'model-call', window: 'utc-day' },
    };
    expect(
      validatePolicyDocument({ schemaVersion: 1, statements: [grant] }).statements[0]
    ).toMatchObject({ grant: { limit: 10 } });
    const adjusted = { ...grant, grant: { ...grant.grant, limit: 1 } };
    expect(
      validatePolicyDocument({ schemaVersion: 1, statements: [adjusted] }).statements[0]
    ).toMatchObject({ grant: { limit: 1 } });
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [grant, { ...adjusted, id: 'parallel-allocation' }],
      })
    ).toThrow('Only one Server repair allocation can be active.');
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [
          { ...grant, scope: { ...grant.scope, actions: ['repair.model-call', 'tool.use'] } },
        ],
      })
    ).toThrow('Repair allocation requires its exact human-authored Server Policy scope.');
  });

  it('recognizes an author reducing or withdrawing passive observation disclosure', () => {
    const secondPrincipal = {
      kind: 'human' as const,
      id: 'usr_00000000-0000-7000-8000-000000000002',
    };
    const widerScope = { ...scope, subjects: [principal, secondPrincipal] };
    const observer = {
      ...binding,
      mode: 'observe' as const,
      stage: 'completed' as const,
      scope: widerScope,
      inputDisclosure: widerScope,
      lifetime: { anchor: binding.lifetime.anchor, notAfter: '2026-12-31T00:00:00Z' },
    };
    const current: PolicyDocumentV1 = { schemaVersion: 1, statements: [observer] };
    const reduced = preparePolicyDocument({
      current,
      proposed: {
        schemaVersion: 1,
        statements: [
          {
            ...observer,
            scope,
            inputDisclosure: scope,
            lifetime: { ...observer.lifetime, notAfter: '2026-11-30T00:00:00Z' },
          },
        ],
      },
      userId,
      now: '2026-10-18T01:00:00Z',
    });
    expect(reduced.classification).toBe('narrowing');
    expect(reduced.document.statements[0]?.lifetime.notAfter).toBe('2026-11-30T00:00:00Z');
    expect(
      preparePolicyDocument({
        current,
        proposed: { schemaVersion: 1, statements: [] },
        userId,
        now: '2026-10-18T01:00:00Z',
      }).classification
    ).toBe('narrowing');
  });

  it('keeps constraint withdrawal and changes to disclosure authority under widening review', () => {
    const observer = {
      ...binding,
      mode: 'observe' as const,
      stage: 'completed' as const,
      lifetime: { anchor: binding.lifetime.anchor, notAfter: '2026-12-31T00:00:00Z' },
    };
    const prepare = (current: PolicyDocumentV1, statements: unknown[], author = userId) =>
      preparePolicyDocument({
        current,
        proposed: { schemaVersion: 1, statements },
        userId: author,
        now: '2026-10-18T01:00:00Z',
      }).classification;
    expect(prepare(document, [])).toBe('widening');
    const observed: PolicyDocumentV1 = { schemaVersion: 1, statements: [observer] };
    expect(
      prepare(observed, [{ ...observer, lifetime: { anchor: observer.lifetime.anchor } }])
    ).toBe('widening');
    expect(
      prepare(observed, [
        {
          ...observer,
          participant: { ...observer.participant, version: `sha256:${'2'.repeat(64)}` },
        },
      ])
    ).toBe('widening');
    expect(prepare(observed, [], 'usr_00000000-0000-7000-8000-000000000002')).toBe('widening');
  });

  it('pins content independently of object key order and preserves unrelated statement versions', () => {
    expect(policyDigest({ b: 1, a: 2 })).toBe(policyDigest({ a: 2, b: 1 }));
    const original = policyDigest(binding);
    const prepared = preparePolicyDocument({
      current: document,
      proposed: {
        schemaVersion: 1,
        statements: [
          binding,
          {
            ...binding,
            id: 'future-binding',
            state: 'inactive',
            order: 1,
            author: { kind: 'human', id: 'usr_00000000-0000-7000-8000-000000000002' },
          },
        ],
      },
      userId,
      now: '2026-10-18T01:00:00Z',
    });
    expect(policyDigest(prepared.document.statements[0])).toBe(original);
    expect(policyDigest(prepared.document)).not.toBe(policyDigest(document));
    expect(prepared.document.statements[1]?.author).toEqual(principal);
    expect(prepared.diff).toEqual({ added: ['future-binding'], changed: [], removed: [] });
    expect(prepared.classification).toBe('widening');
  });

  it('uses exact current subject, target, process, expiry and author facts for selection', () => {
    const select = (currentProposal = proposal, authorCurrent = true, currentDocument = document) =>
      selectPolicyBindings({
        document: currentDocument,
        proposal: currentProposal,
        now: Date.parse('2026-10-18T01:00:00Z'),
        authorCurrent: () => authorCurrent,
        anchorCurrent: () => true,
      });
    expect(select()).toHaveLength(1);
    expect(select({ ...proposal, resource: { ...proposal.resource, toolName: 'write' } })).toEqual(
      []
    );
    // A-POL-93: a required gate stays selected after its author loses authority; an observer drops.
    expect(select(proposal, false)).toEqual([binding]);
    const observer: PolicyBindingV1 = {
      ...binding,
      id: 'observer',
      mode: 'observe',
      stage: 'completed',
      failure: 'continue',
      lifetime: { anchor: binding.lifetime.anchor },
    };
    expect(select(proposal, true, { schemaVersion: 1, statements: [observer] })).toEqual([
      observer,
    ]);
    expect(select(proposal, false, { schemaVersion: 1, statements: [observer] })).toEqual([]);
    expect(
      select({
        ...proposal,
        subject: {
          ...proposal.subject,
          process: { workspaceId, threadId, turnId: 'tu_00000000-0000-7000-8000-000000000002' },
        },
      })
    ).toEqual([]);
    expect(
      select(proposal, true, {
        schemaVersion: 1,
        statements: [
          { ...binding, lifetime: { ...binding.lifetime, notAfter: '2026-10-18T00:30:00Z' } },
        ],
      })
    ).toEqual([]);
  });

  it('refuses unsupported activation and disclosure widening rather than treating it as a grant', () => {
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [{ ...binding, inputDisclosure: { ...scope, actions: ['vault.use'] } }],
      })
    ).toThrow(/disclosure/);
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [
          { ...binding, scope: { ...scope, subjects: [{ kind: 'agent', id: 'worker' }] } },
        ],
      })
    ).toThrow(/Agent principal/);
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [
          {
            ...binding,
            lifetime: {
              ...binding.lifetime,
              anchor: { owner: { kind: 'server' }, kind: 'server', id: 'server' },
            },
          },
        ],
      })
    ).toThrow(/Workspace transaction/);
  });

  it('refuses active advice and transform without a safe participant-output owner', () => {
    for (const mode of ['advise', 'transform'] as const) {
      for (const state of ['active', 'shadow'] as const)
        expect(() =>
          validatePolicyDocument({
            schemaVersion: 1,
            statements: [{ ...binding, mode, state, stage: 'propose' }],
          })
        ).toThrow(/safe participant output reference/);
    }
  });
});

// User consent uses the existing statement owner with one exact User home and deterministic participants only.
describe('exact User Policy statement scope', () => {
  const foreignUserId = 'usr_00000000-0000-7000-8000-000000000002';
  const resource = {
    kind: 'container' as const,
    container: { kind: 'user', id: userId, owner: { kind: 'user' as const, userId } },
  };
  const userScope = { subjects: [principal], actions: ['vault.use'], resources: [resource] };
  const userBinding: PolicyBindingV1 = {
    ...binding,
    id: 'user-consent',
    operation: 'vault.binding-replace',
    scope: userScope,
    inputDisclosure: userScope,
    failure: 'error',
    lifetime: { anchor: resource.container, uses: 1 },
  };
  const userProposal = {
    ...proposal,
    operation: 'vault.binding-replace',
    workspaceId: null,
    resource,
    capabilityCallId: null,
    subject: {
      ...proposal.subject,
      actor: { kind: 'user' as const, id: userId },
      process: null,
      credentialKind: 'local' as const,
    },
  };

  it.each(['gate', 'observe'] as const)(
    'admits and selects an exact deterministic User %s',
    (mode) => {
      const statement: PolicyBindingV1 =
        mode === 'gate'
          ? userBinding
          : {
              ...userBinding,
              mode,
              stage: 'completed',
              failure: 'continue',
              lifetime: { anchor: resource.container },
            };
      const document = validatePolicyDocument({ schemaVersion: 1, statements: [statement] });
      expect(document.statements).toEqual([statement]);
      expect(
        selectPolicyBindings({
          document,
          proposal: userProposal,
          stage: mode === 'gate' ? 'decide' : 'completed',
          now: Date.parse('2026-10-18T01:00:00Z'),
          authorCurrent: (id) => id === userId,
          anchorCurrent: (anchor) => policyDigest(anchor) === policyDigest(resource.container),
        })
      ).toEqual([statement]);
    }
  );

  it('selects the User owner independently of descriptive Workspace process lineage and rechecks current predicates', () => {
    const document = validatePolicyDocument({ schemaVersion: 1, statements: [userBinding] });
    const input = {
      document,
      proposal: { ...userProposal, subject: proposal.subject },
      stage: 'decide' as const,
      now: Date.parse('2026-10-18T01:00:00Z'),
      authorCurrent: () => true,
      anchorCurrent: () => true,
    };
    expect(selectPolicyBindings(input)).toEqual([userBinding]);
    // A-POL-93: a required User gate stays selected after author loss; a User observer drops.
    expect(selectPolicyBindings({ ...input, authorCurrent: () => false })).toEqual([userBinding]);
    const userObserver: PolicyBindingV1 = {
      ...userBinding,
      id: 'user-observe',
      mode: 'observe',
      stage: 'completed',
      failure: 'continue',
      lifetime: { anchor: resource.container },
    };
    expect(
      selectPolicyBindings({
        ...input,
        document: validatePolicyDocument({ schemaVersion: 1, statements: [userObserver] }),
        stage: 'completed',
        authorCurrent: () => false,
      })
    ).toEqual([]);
    expect(selectPolicyBindings({ ...input, anchorCurrent: () => false })).toEqual([]);
    expect(
      selectPolicyBindings({
        ...input,
        document: {
          schemaVersion: 1,
          statements: [
            {
              ...userBinding,
              lifetime: { ...userBinding.lifetime, notAfter: '2026-10-18T00:30:00Z' },
            },
          ],
        },
      })
    ).toEqual([]);
    expect(
      selectPolicyBindings({
        ...input,
        proposal: {
          ...userProposal,
          resource: {
            kind: 'container',
            container: {
              kind: 'user',
              id: foreignUserId,
              owner: { kind: 'user', userId: foreignUserId },
            },
          },
        },
      })
    ).toEqual([]);
  });

  it.each([
    'mixed-home',
    'foreign-anchor',
    'contradictory-resource',
    'foreign-disclosure',
  ] as const)('refuses %s before User statement activation', (mismatch) => {
    const foreignResource = {
      kind: 'container' as const,
      container: {
        kind: 'user',
        id: foreignUserId,
        owner: { kind: 'user' as const, userId: foreignUserId },
      },
    };
    let candidate = userBinding;
    if (mismatch === 'mixed-home')
      candidate = {
        ...userBinding,
        scope: {
          ...userScope,
          resources: [
            resource,
            {
              kind: 'container',
              container: {
                kind: 'workspace',
                id: workspaceId,
                owner: { kind: 'workspace', workspaceId },
              },
            },
          ],
        },
      };
    if (mismatch === 'foreign-anchor')
      candidate = { ...userBinding, lifetime: { anchor: foreignResource.container } };
    if (mismatch === 'contradictory-resource')
      candidate = {
        ...userBinding,
        scope: {
          ...userScope,
          resources: [{ ...resource, container: { ...resource.container, id: foreignUserId } }],
        },
      };
    if (mismatch === 'foreign-disclosure')
      candidate = {
        ...userBinding,
        inputDisclosure: { ...userScope, resources: [foreignResource] },
      };
    expect(() => validatePolicyDocument({ schemaVersion: 1, statements: [candidate] })).toThrow();
  });

  it('keeps an admitted Workspace agent gate available while refusing User agent activation', () => {
    const declaration = {
      id: 'principal:reviewer',
      kind: 'agent-principal' as const,
      agentId: 'reviewer',
      author: principal,
      authority: binding.authority,
      authoredAt: binding.authoredAt,
      state: 'active' as const,
      creator: principal,
      responsibleHumanId: userId,
      responsibility: principal,
      scope: { ...scope, subjects: [{ kind: 'agent' as const, id: 'reviewer' }] },
      lifetime: {
        anchor: {
          owner: { kind: 'workspace' as const, workspaceId },
          kind: 'workspace',
          id: workspaceId,
        },
      },
    };
    const agentBinding: PolicyBindingV1 = {
      ...binding,
      participant: { kind: 'agent', id: 'reviewer', version: policyDigest(declaration) },
    };
    expect(
      validatePolicyDocument({ schemaVersion: 1, statements: [declaration, agentBinding] })
        .statements
    ).toEqual([declaration, agentBinding]);
    const userAgentScope = { ...userScope, actions: ['tool.use'] };
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [
          declaration,
          {
            ...agentBinding,
            scope: userAgentScope,
            inputDisclosure: userAgentScope,
            lifetime: { anchor: resource.container },
          },
        ],
      })
    ).toThrow();
    const userDeclaration = {
      ...declaration,
      scope: { ...userAgentScope, subjects: declaration.scope.subjects },
      lifetime: { anchor: resource.container },
    };
    expect(() =>
      validatePolicyDocument({
        schemaVersion: 1,
        statements: [
          userDeclaration,
          {
            ...agentBinding,
            participant: { ...agentBinding.participant, version: policyDigest(userDeclaration) },
            scope: userAgentScope,
            inputDisclosure: userAgentScope,
            lifetime: { anchor: resource.container },
          },
        ],
      })
    ).toThrow();
  });
});

it('inherits only restrictive gates and Tool conditions from verified issuer principals', () => {
  const inherited = {
    ...proposal,
    subject: {
      ...proposal.subject,
      principal: { kind: 'human' as const, id: 'usr_00000000-0000-7000-8000-000000000002' },
    },
    restrictingPrincipals: [principal],
  };
  const select = (value: PolicyBindingV1) =>
    selectPolicyBindings({
      document: { schemaVersion: 1, statements: [value] },
      proposal: inherited,
      now: Date.parse('2026-11-15T00:00:00Z'),
      authorCurrent: () => true,
      anchorCurrent: () => true,
    });
  expect(select(binding).map((value) => value.id)).toEqual(['review']);
  expect(select({ ...binding, mode: 'observe', stage: 'completed' })).toEqual([]);
  expect(select({ ...binding, mode: 'advise' })).toEqual([]);
  const conditions: PolicyDocumentV1 = {
    schemaVersion: 1,
    statements: (['prohibit', 'require_approval', 'allow'] as const).map((effect) => ({
      kind: 'permission',
      id: effect,
      state: 'active',
      effect,
      grant: { kind: 'ordinary' },
      author: principal,
      authority: binding.authority,
      authoredAt: binding.authoredAt,
      scope,
      lifetime: {
        anchor: { owner: { kind: 'workspace', workspaceId }, kind: 'workspace', id: workspaceId },
      },
    })),
  };
  expect(
    selectHumanToolConditions({
      document: conditions,
      proposal: {
        workspaceId,
        serverId: 'issues',
        toolName: 'read',
        subject: inherited.subject,
        restrictingPrincipals: inherited.restrictingPrincipals,
      },
    }).map((value) => value.id)
  ).toEqual(['prohibit', 'require_approval']);
  expect(
    selectPolicyBindings({
      document,
      proposal: { ...inherited, resource: { ...proposal.resource, toolName: 'write' } },
      now: Date.now(),
      authorCurrent: () => true,
      anchorCurrent: () => true,
    })
  ).toEqual([]);
});

it('keeps stored vault.admin bindings valid and selectable for grant issuance and Vault list bindings', () => {
  const workspaceContainer = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace' as const,
    id: workspaceId,
  };
  const vaultAdminScope = {
    subjects: [principal],
    actions: ['vault.admin'],
    resources: [{ kind: 'container' as const, container: workspaceContainer }],
  };
  for (const operation of [
    'vault.grant-issue',
    'vault.injection-plan-list',
    'vault.injection-receipt-list',
  ] as const) {
    const storedBinding: PolicyBindingV1 = {
      ...binding,
      id: `stored-${operation}`,
      operation,
      failure: 'error',
      scope: vaultAdminScope,
      inputDisclosure: vaultAdminScope,
      lifetime: { anchor: workspaceContainer },
    };
    const validated = validatePolicyDocument({ schemaVersion: 1, statements: [storedBinding] });
    expect(validated.statements).toEqual([storedBinding]);
    expect(
      selectPolicyBindings({
        document: validated,
        proposal: {
          ...proposal,
          operation,
          resource: { kind: 'container', container: workspaceContainer },
          capabilityCallId: null,
          subject: { ...proposal.subject, process: null, credentialKind: 'session' },
        },
        stage: 'decide',
        now: Date.parse('2026-10-18T01:00:00Z'),
        authorCurrent: () => true,
        anchorCurrent: () => true,
      })
    ).toEqual([storedBinding]);
  }
  // New bindings on Vault list operations may also name vault.read directly, whereas vault.grant-issue stays on vault.admin.
  const vaultReadScope = { ...vaultAdminScope, actions: ['vault.read'] };
  for (const operation of ['vault.injection-plan-list', 'vault.injection-receipt-list'] as const) {
    const readBinding: PolicyBindingV1 = {
      ...binding,
      id: `read-${operation}`,
      operation,
      failure: 'error',
      scope: vaultReadScope,
      inputDisclosure: vaultReadScope,
      lifetime: { anchor: workspaceContainer },
    };
    expect(
      validatePolicyDocument({ schemaVersion: 1, statements: [readBinding] }).statements
    ).toEqual([readBinding]);
  }
  expect(() =>
    validatePolicyDocument({
      schemaVersion: 1,
      statements: [
        {
          ...binding,
          id: 'wrong-grant-issue-action',
          operation: 'vault.grant-issue',
          failure: 'error',
          scope: vaultReadScope,
          inputDisclosure: vaultReadScope,
          lifetime: { anchor: workspaceContainer },
        },
      ],
    })
  ).toThrow(/registered action/);
});

describe('Policy groups in restrictions (sprint-access 4.2)', () => {
  const userB = 'usr_00000000-0000-7000-8000-000000000002';
  const userC = 'usr_00000000-0000-7000-8000-000000000003';
  const serverAnchor = { owner: { kind: 'server' as const }, kind: 'server', id: 'server' };
  const workspaceAnchor = {
    owner: { kind: 'workspace' as const, workspaceId },
    kind: 'workspace',
    id: workspaceId,
  };

  it('refuses group subjects on user containers with a clear message and accepts Server, Workspace, Tool, and Action restrictions', () => {
    const serverProhibit = {
      id: 'srv-group-prohibit',
      kind: 'permission' as const,
      state: 'active' as const,
      effect: 'prohibit' as const,
      grant: { kind: 'ordinary' as const },
      author: principal,
      authority: { kind: 'human' as const, userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      lifetime: { anchor: serverAnchor },
      scope: {
        subjects: [{ kind: 'group' as const, id: 'contractors' }],
        actions: ['workspace.write'],
        resources: [{ kind: 'container' as const, container: workspaceAnchor }],
      },
    };
    const toolRestrict = {
      ...serverProhibit,
      id: 'tool-group-approve',
      effect: 'require_approval' as const,
      lifetime: { anchor: workspaceAnchor },
      scope: {
        subjects: [{ kind: 'group' as const, id: 'contractors' }],
        actions: ['tool.use'],
        resources: [
          { kind: 'mcp-tool' as const, workspaceId, serverId: 'issues', toolName: 'read' },
        ],
      },
    };
    const actionRestrict = {
      ...serverProhibit,
      id: 'action-group-approve',
      effect: 'require_approval' as const,
      lifetime: { anchor: workspaceAnchor },
      scope: {
        subjects: [{ kind: 'group' as const, id: 'contractors' }],
        actions: ['action.execute'],
        resources: [{ kind: 'container' as const, container: workspaceAnchor }],
      },
    };
    const validDoc = validatePolicyDocument({
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [userB] }],
      statements: [serverProhibit, toolRestrict, actionRestrict],
    });
    expect(validDoc.groups).toEqual([{ id: 'contractors', members: [userB] }]);

    // User container with group subject is explicitly refused, naming accepted forms.
    const userContainerGroupDoc = {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [userB] }],
      statements: [
        {
          ...serverProhibit,
          scope: {
            ...serverProhibit.scope,
            resources: [
              {
                kind: 'container',
                container: { owner: { kind: 'user', userId: userB }, kind: 'user', id: userB },
              },
            ],
          },
        },
      ],
    };
    const checked = checkPolicyDocument(userContainerGroupDoc);
    expect(checked).toBeInstanceOf(Error);
    expect((checked as Error).message).toMatch(
      /user-container restrictions.*Server and Workspace container prohibitions/
    );
    expect(() => validatePolicyDocument(userContainerGroupDoc)).toThrow(
      /user-container restrictions.*Server and Workspace container prohibitions/
    );
  });

  it('treats member-only group edits as statement changes, updates effective digests, and evaluates Tool/Action conditions and scope containment via one owner', () => {
    const statement = {
      id: 'action-group-approve',
      kind: 'permission' as const,
      state: 'active' as const,
      effect: 'require_approval' as const,
      grant: { kind: 'ordinary' as const },
      author: principal,
      authority: { kind: 'human' as const, userId },
      authoredAt: '2026-12-26T00:00:00.000Z',
      lifetime: { anchor: workspaceAnchor },
      scope: {
        subjects: [{ kind: 'group' as const, id: 'contractors' }],
        actions: ['action.execute'],
        resources: [{ kind: 'container' as const, container: workspaceAnchor }],
      },
    };
    const current: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [userB] }],
      statements: [statement],
    };
    // Member-only edit: exact same statement bytes, different group members.
    const nextProposed: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [userB, userC] }],
      statements: [statement],
    };
    const prepared = preparePolicyDocument({
      current,
      proposed: nextProposed,
      userId,
      now: '2026-12-26T01:00:00.000Z',
    });
    expect(prepared.classification).toBe('widening');
    expect(prepared.diff.changed).toEqual(['action-group-approve']);
    expect(prepared.document.statements[0]?.authoredAt).toBe('2026-12-26T01:00:00.000Z');
    expect(policyDigest(prepared.document)).not.toBe(policyDigest(current));
    expect(effectivePolicyStatementDigest(statement, nextProposed)).not.toBe(
      effectivePolicyStatementDigest(statement, current)
    );

    // Editing only an unreferenced group also never classifies as unchanged.
    const unreferencedEdit = preparePolicyDocument({
      current: { schemaVersion: 1, groups: [{ id: 'unused', members: [] }], statements: [] },
      proposed: { schemaVersion: 1, groups: [{ id: 'unused', members: [userB] }], statements: [] },
      userId,
      now: '2026-12-26T01:00:00.000Z',
    });
    expect(unreferencedEdit.classification).toBe('widening');

    // Action and Tool conditions match group members directly and via restrictingPrincipals.
    expect(
      selectHumanActionConditions({
        document: prepared.document,
        workspaceId,
        userIds: [userC],
        action: 'action.execute',
      })
    ).toHaveLength(1);
    expect(
      selectHumanActionConditions({
        document: current,
        workspaceId,
        userIds: [userC],
        action: 'action.execute',
      })
    ).toHaveLength(0);

    const toolDoc: PolicyDocumentV1 = {
      schemaVersion: 1,
      groups: [{ id: 'contractors', members: [userB] }],
      statements: [
        {
          ...statement,
          id: 'tool-group-prohibit',
          effect: 'prohibit',
          scope: {
            subjects: [{ kind: 'group', id: 'contractors' }],
            actions: ['tool.use'],
            resources: [{ kind: 'mcp-tool', workspaceId, serverId: 'issues', toolName: 'read' }],
          },
        },
      ],
    };
    expect(
      selectHumanToolConditions({
        document: toolDoc,
        proposal: {
          workspaceId,
          serverId: 'issues',
          toolName: 'read',
          subject: {
            ...proposal.subject,
            principal: { kind: 'agent', id: 'worker-1' },
            responsibleHumanId: userB,
          },
          restrictingPrincipals: [{ kind: 'human', id: userB }],
        },
      })
    ).toHaveLength(1);

    // Group-aware scope containment detects removing a member as weakening a restriction.
    expect(
      policyScopeContains(
        statement.scope,
        statement.scope,
        [{ id: 'contractors', members: [userB, userC] }],
        [{ id: 'contractors', members: [userB] }]
      )
    ).toBe(true);
    expect(
      policyScopeContains(
        statement.scope,
        statement.scope,
        [{ id: 'contractors', members: [userB] }],
        [{ id: 'contractors', members: [userB, userC] }]
      )
    ).toBe(false);
  });
});
