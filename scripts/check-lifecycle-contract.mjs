#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { checkWorkspaceLifecycleWriters } from './check-workspace-lifecycle-writers.mjs';

const text = z.string().regex(/\S/, 'expected non-blank text');
const list = z.array(text);
const nonempty = list.min(1);
const record = z.strictObject;
const guarantee = z.enum(['G1', 'G2', 'G3', 'G4', 'G5', 'G6']);
const count = z.int().nonnegative();
const proof = record({ protocol: text, fields: nonempty, rule: text });
const boundary = record({ owner: text, proofs: nonempty, decision: text });
const object = record({
  name: text,
  store: text,
  owner: text,
  states: list,
  terminal: list,
  transitions: list,
  state_guarantees: z.record(text, z.array(guarantee).min(1)).optional(),
});
const edge = record({
  id: text,
  object: text,
  from: text,
  to: text,
  trigger: text,
  guard: text,
  writer: text,
  protocol: text,
  effects: text,
  premises: nonempty,
  exit: record({ deadline: text, disposition: text }),
  guarantees: z.array(guarantee).min(1).optional(),
});
const participant = record({
  identity: record({
    record: text,
    meaning: text,
    key: nonempty,
    immutable_subject: nonempty,
    unique: text,
    retained: text,
  }),
  admission: record({
    operation: text,
    owner: text,
    initial_state: text,
    allowed_sandbox_states: nonempty,
    predicate: text,
    commit: text,
    exposure: text,
    guarantees: z.array(guarantee).min(1),
    handoff: text,
    limits: text,
  }),
  disposal: record({ member: text, whole: text, unresolved: text, capture: text }),
  occupancy: record({ sandbox: text, volume: text, ready: text }),
  task_barrier: text,
});
const schema = record({
  kind: z.literal('openkit-target-lifecycle-contract'),
  version: z.literal('v3'),
  schemaVersion: z.literal(1),
  counts: record({
    objects: count,
    lifecycle_objects: count,
    non_lifecycle_objects: count,
    states: count,
    non_terminal_states: count,
    terminal_states: count,
    transitions: count,
    protocols: count,
    premises: count,
  }),
  owners: nonempty,
  objects: z.array(object).min(1),
  transitions: z.array(edge).min(1),
  protocols: z.array(record({ id: text, rule: text })),
  premises: z.array(record({ id: text, statement: text })),
  guarantees: z.array(record({ id: text, rule: text })),
  retained_guarantees: z.array(record({ id: text, subject: text, rule: text })),
  participant_contract: participant,
  proofs: record({
    workspace_publication: proof,
    host_observation: proof,
    member_disposition: proof,
    whole_retirement: proof,
    command_result: proof,
    external_handoff: proof,
  }),
  boundaries: record({
    U1: boundary,
    U2: boundary,
    U3: boundary.extend({
      write_map: z
        .array(
          record({
            id: text,
            from: text,
            to: text,
            guard: text,
            owner: text,
            path: text,
            symbol: text,
            write: text,
          })
        )
        .min(1),
    }),
  }),
});

function unique(values, label) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) throw Error(`${label}: duplicate ${value}`);
    seen.add(value);
  }
  return seen;
}

function known(values, value, label) {
  if (!values.has(value)) throw Error(`${label}: unknown ${value}`);
}

function vocabulary(rows, expected, label) {
  const actual = unique(
    rows.map((row) => row.id),
    label
  );
  const required = new Set(expected);
  for (const id of required) known(actual, id, label);
  for (const id of actual) known(required, id, label);
  return actual;
}

/** Check the target graph and its evidence contracts independently of current runtime code. */
export function validateLifecycleContract(candidate) {
  const model = schema.parse(candidate);
  const owners = unique(model.owners, 'owners');
  const protocols = vocabulary(model.protocols, ['P1', 'P2', 'P3', 'P4', 'L0'], 'protocols');
  const premises = vocabulary(
    model.premises,
    ['PM1', 'PM2', 'PM3', 'PM4', 'PM5', 'PM6', 'PM7', 'PM8', 'PM9'],
    'premises'
  );
  vocabulary(model.guarantees, guarantee.options, 'guarantees');
  vocabulary(model.retained_guarantees, ['D1', 'D2', 'D3', 'D4', 'D5'], 'retained_guarantees');
  unique(
    model.objects.map((obj) => obj.name),
    'objects'
  );
  const objects = new Map(model.objects.map((obj) => [obj.name, obj]));
  const edges = unique(
    model.transitions.map((transition) => transition.id),
    'transitions'
  );
  const byId = new Map(model.transitions.map((transition) => [transition.id, transition]));
  for (const t of model.transitions) {
    const obj = objects.get(t.object);
    if (!obj) throw Error(`${t.id}: unknown object ${t.object}`);
    if (t.writer !== obj.owner) throw Error(`${t.id}: writer must match owner ${obj.owner}`);
    if (!obj.states.includes(t.from)) throw Error(`${t.id}: unknown source ${t.from}`);
    if (!obj.states.includes(t.to)) throw Error(`${t.id}: unknown target ${t.to}`);
    if (obj.terminal.includes(t.from)) throw Error(`${t.id}: terminal source ${t.from}`);
    if (t.from === t.to) throw Error(`${t.id}: lifecycle edge must change state`);
    if (!obj.transitions.includes(t.id))
      throw Error(`${t.id}: absent from ${obj.name} transition index`);
    if (t.protocol !== 'none') known(protocols, t.protocol, t.id);
    for (const id of unique(t.premises, t.id)) known(premises, id, t.id);
  }

  let states = 0;
  let terminal = 0;
  let lifecycles = 0;
  for (const obj of model.objects) {
    known(owners, obj.owner, obj.name);
    const local = unique(obj.states, obj.name);
    const finals = unique(obj.terminal, obj.name);
    for (const state of finals) known(local, state, obj.name);
    const exits = new Set();
    for (const id of unique(obj.transitions, obj.name)) {
      const t = byId.get(id);
      if (t?.object !== obj.name) throw Error(`${obj.name}: invalid transition index entry ${id}`);
      exits.add(t.from);
    }
    for (const state of local) {
      if (!finals.has(state) && !exits.has(state))
        throw Error(`${obj.name}.${state}: missing exit`);
    }
    states += local.size;
    terminal += finals.size;
    if (local.size) lifecycles++;
  }

  const membership = model.participant_contract;
  const member = objects.get(membership.identity.record);
  if (
    !member ||
    member.name !== 'SandboxParticipant' ||
    member.owner !== membership.admission.owner
  )
    throw Error('participant admission requires its object owner');
  if (!member.state_guarantees) throw Error('participant state guarantees required');
  for (const state of member.states)
    known(new Set(Object.keys(member.state_guarantees)), state, 'participant guarantees');
  for (const state of Object.keys(member.state_guarantees))
    known(new Set(member.states), state, 'participant guarantees');
  known(
    new Set(member.states.filter((s) => !member.terminal.includes(s))),
    membership.admission.initial_state,
    'participant admission'
  );
  for (const state of membership.admission.allowed_sandbox_states)
    known(new Set(objects.get('Sandbox')?.states), state, 'participant placement');
  for (const [name, p] of Object.entries(model.proofs)) {
    known(protocols, p.protocol, name);
    unique(p.fields, name);
  }
  const proofs = new Set(Object.keys(model.proofs));
  for (const [unit, rule] of Object.entries(model.boundaries)) {
    known(owners, rule.owner, unit);
    for (const name of unique(rule.proofs, unit)) known(proofs, name, unit);
  }

  const closeout = model.boundaries.U3.write_map;
  unique(
    closeout.map(({ id }) => id),
    'S5 closeout edges'
  );
  for (const { id, owner } of closeout) known(owners, owner, id);

  const measured = {
    objects: objects.size,
    lifecycle_objects: lifecycles,
    non_lifecycle_objects: objects.size - lifecycles,
    states,
    non_terminal_states: states - terminal,
    terminal_states: terminal,
    transitions: edges.size,
    protocols: protocols.size,
    premises: premises.size,
  };
  for (const [key, value] of Object.entries(measured)) {
    if (model.counts[key] !== value)
      throw Error(`counts.${key}: expected ${value}, found ${model.counts[key]}`);
  }
  return measured;
}

if (import.meta.main) {
  try {
    const path =
      process.argv[2] ?? new URL('../docs/core/lifecycle-contract.json', import.meta.url);
    const contract = JSON.parse(readFileSync(path, 'utf8'));
    console.log(JSON.stringify(validateLifecycleContract(contract)));
    if (!process.argv[2]) {
      const { sites, s5Sites, knownSql, reviewedSql } = checkWorkspaceLifecycleWriters(contract);
      for (const { id, site } of [...sites, ...s5Sites]) console.log(`${id} ${site}`);
      console.log(`SQLite SQL inputs: ${knownSql} constant, ${reviewedSql.opaque} opaque`);
      console.log(
        `Reviewed SQL baseline: ${reviewedSql.opaque} opaque sites, ${reviewedSql.raw} raw batch uses`
      );
    }
  } catch (error) {
    console.error(`Lifecycle contract: ${error.message}`);
    process.exitCode = 1;
  }
}
