#!/usr/bin/env node
/*
Rule: inside a catch clause, including every nested function body, a throw passes only when its
expression, after parentheses and type assertions, is either the exact unassigned catch binding or a
new expression whose final plain object literal argument has the exact unassigned catch binding at
its last literal `cause` key. Every other throw is reported.
*/
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript6';
import { bindSource } from './lib/source-bindings.mjs';

const printer = ts.createPrinter({ removeComments: true });

export function missingCauses(path, text) {
  const { source, checker } = bindSource(path, text);
  const declarationOf = (node) =>
    (ts.isShorthandPropertyAssignment(node.parent)
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node)
    )?.declarations?.[0];
  const isBinding = (node, binding) => {
    if (!binding) return false;
    const value = ts.skipOuterExpressions(node);
    return ts.isIdentifier(value) && declarationOf(value) === binding;
  };
  const assignedCache = new Map();
  const bindingIsAssigned = (clause) => {
    const binding = clause.variableDeclaration;
    if (!binding) return false;
    if (assignedCache.has(clause)) return assignedCache.get(clause);
    let assigned = false;
    const name = ts.isIdentifier(binding.name) ? binding.name.text : undefined;
    // A function-scoped `var` of the same name in the catch body writes the catch binding itself.
    const varWritesBinding = (node) => {
      if (!(ts.isVariableDeclaration(node) || ts.isBindingElement(node))) return false;
      if (!ts.isIdentifier(node.name) || node.name.text !== name) return false;
      let list = node.parent;
      while (list && !ts.isVariableDeclarationList(list)) list = list.parent;
      if (!list || list.flags & ts.NodeFlags.BlockScoped) return false;
      for (let up = node.parent; up && up !== clause; up = up.parent)
        if (ts.isFunctionLike(up)) return false;
      return true;
    };
    const visitWrite = (node) => {
      if (ts.isIdentifier(node) && ts.isAssignmentTarget(node) && declarationOf(node) === binding)
        assigned = true;
      if (name && varWritesBinding(node)) assigned = true;
      if (!assigned) ts.forEachChild(node, visitWrite);
    };
    visitWrite(clause.block);
    assignedCache.set(clause, assigned);
    return assigned;
  };
  const carriesCause = (arg, binding) => {
    const options = ts.skipOuterExpressions(arg);
    if (!binding || !ts.isObjectLiteralExpression(options)) return false;
    for (const prop of options.properties.toReversed()) {
      if (!prop.name || ts.isComputedPropertyName(prop.name)) return false;
      if (prop.name.text !== 'cause') continue;
      if (ts.isShorthandPropertyAssignment(prop)) return declarationOf(prop.name) === binding;
      return ts.isPropertyAssignment(prop) && isBinding(prop.initializer, binding);
    }
    return false;
  };
  const passes = (expression, clause) => {
    if (bindingIsAssigned(clause)) return false;
    const binding = clause.variableDeclaration;
    const node = ts.skipOuterExpressions(expression);
    if (isBinding(node, binding)) return true;
    const options = ts.isNewExpression(node) ? node.arguments?.at(-1) : undefined;
    return !!options && carriesCause(options, binding);
  };

  const sites = [];
  const inspect = (expression, clause) => {
    if (passes(expression, clause)) return;
    const node = ts.skipOuterExpressions(expression);
    const digest = createHash('sha256');
    const fingerprint = (part) =>
      digest.update(printer.printNode(ts.EmitHint.Unspecified, part, source)).update('\0');
    for (let parent = node.parent; parent && parent !== clause; parent = parent.parent)
      if (ts.isIfStatement(parent) || ts.isCaseClause(parent)) fingerprint(parent.expression);
    fingerprint(node);
    const key = `${path}#${digest.digest('hex').slice(0, 16)}`;
    const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const constructorName =
      ts.isNewExpression(node) || ts.isCallExpression(node)
        ? node.expression.getText()
        : ts.SyntaxKind[node.kind];
    sites.push({ key, line, constructorName });
  };
  const visit = (node, clause) => {
    if (ts.isCatchClause(node)) clause = node;
    if (clause && ts.isThrowStatement(node)) inspect(node.expression, clause);
    ts.forEachChild(node, (child) => visit(child, clause));
  };
  visit(source);
  return sites;
}

function scan(root) {
  const sites = [];
  for (const path of readdirSync(root, { recursive: true }).sort()) {
    if (!/\.[cm]?[jt]sx?$/.test(path) || /\.(test|spec)\.[^.]+$|(^|\/)test-support\//.test(path))
      continue;
    const text = readFileSync(join(root, path), 'utf8');
    if (text.includes('catch')) sites.push(...missingCauses(path, text));
  }
  return sites;
}

export function compareAllowances(sites, allowed) {
  const remaining = new Map();
  for (const [key, reason] of allowed) {
    if (!reason.trim()) throw new Error(`Missing cause allowance reason for ${key}`);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const failures = [];
  for (const { key, line, constructorName } of sites) {
    const count = remaining.get(key) ?? 0;
    if (count) remaining.set(key, count - 1);
    else
      failures.push(
        `${key.split('#')[0]}:${line}: rethrow the caught value or carry it as cause (${constructorName})`
      );
  }
  for (const [key, count] of remaining)
    if (count) failures.push(`Remove ${count} stale cause allowance(s) for ${key}`);
  return failures;
}

if (import.meta.main) {
  const root = fileURLToPath(new URL('../apps/nanocore/src/', import.meta.url));
  const sites = scan(root);
  const failures = compareAllowances(sites, allowances());
  for (const failure of failures) console.error(failure);
  if (failures.length) process.exitCode = 1;
  else console.log(`Error causes: PASS (${sites.length} retained sites, shrink only)`);
}

function allowances() {
  return `
action-center.ts 2955efab8bcba36c | Attention reads project the published message through a dedicated read error.
administration/administration-operations.ts f7577605f8f40d04 c1709bf304772322 c1709bf304772322 c1709bf304772322 | Administrative changes with uncertain outcomes use the existing recovery signal.
administration/mcp-discovery-preview.ts 5ec5e8559136642f | Preview cleanup preserves a preceding unknown commit outcome.
administrator-cleanup-operations.ts 4d7b920497239431 | Administrator cleanup maps unreadable operation storage to its unavailable result.
administrator-cleanup-operations.ts 341bc02f1e135807 cf66df45f24bf069 | Administrator cleanup maps the failure to its unavailable response.
app-dashboard.ts 980b3373823a2440 | Conversation navigation passes only the published read failure message.
app.ts edd0e5c615fadfb0 dc2ec49daccad0a9 | The HTTP boundary translates worker control refusals and defers unresolved image settlement.
artifact-judgements.ts 62f1ca67092d2303 | The owner translates missing or contradictory evidence into a recovery refusal.
artifact-operations.ts a3a59590b1c55668 | The operation adapter translates a domain refusal into its public code, status and message. Preserve the existing error projection.
artifact-operations.ts 570c6fa30b2b0276 81bd81a5deee4020 8f25d21f72bccdbd fdf432ee499f7f74 12b1f92d92b68572 31ea795fa5f7abfd | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
artifact-reviews.ts ef5176b4cbb49ae1 b9355a3f335f2de3 57dcff1c019c0111 e08794c64414ca27 e7deed23aa4f8d06 e7deed23aa4f8d06 | Artifact Review validation delegates refusal construction to the Review owner.
artifact-reviews.ts 55104ee768721e72 | The Artifact Proposal owner maps apply errors to its public refusal.
auth/admin-recovery.ts f55b6bb17b78fad2 f55b6bb17b78fad2 f55b6bb17b78fad2 f55b6bb17b78fad2 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
auth/better-auth-adapter.ts c045345d1f9d6c99 | The authentication adapter translates a refusal into the external API error shape.
catalog/catalog-operations.ts 5a70b7b9b3cec906 | Skill intake maps source failures to its existing invalid or unavailable input result without carrying private source data.
catalog/skill-ecosystem-source.ts 8cf2a66a23e71d78 8cf2a66a23e71d78 | Skill intake maps source failures to its existing invalid or unavailable input result without carrying private source data.
catalog/skill-local-source.ts 8cf2a66a23e71d78 | Skill intake maps source failures to its existing invalid or unavailable input result without carrying private source data.
catalog/skill-source.ts 8cf2a66a23e71d78 8cf2a66a23e71d78 8cf2a66a23e71d78 8cf2a66a23e71d78 | Skill intake maps source failures to its existing invalid or unavailable input result without carrying private source data.
channels/discord-interaction.ts 0573154cab01fa3a | Discord verification returns one rejection for invalid interaction input.
config/knowledge-base.ts 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
context/bounded-source-view.ts e57b0380d99d1e32 | The bounded decoder classifies malformed text without exposing the source bytes.
context/pdf-text-layer.ts 20505bb98ea25afb 24af0228823c6ade 50b5bed85bee9abe 7e0015f1da06c79d | The document processor exposes closed dependency and cleanup classifications across the processing boundary.
context/pdf-text-layer.ts 117727f77e9fd9b8 | PDF extraction translates the probe failure into its document error.
context/vision-view-child.ts d6cdf406e1c44e16 d6cdf406e1c44e16 | The vision child reports a numeric failure code across the process boundary.
context/weavon-document-text.ts 20505bb98ea25afb | The document processor exposes closed dependency and cleanup classifications across the processing boundary.
context/worker-context-projection.ts d5d762f5270c44b0 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
conversation-file-body.ts dc0959f269478675 | Conversation file decoding maps malformed input to the framing refusal.
conversation-file-routes.ts 9b2868818a73a22a 2eb03e8c21b76fc1 9b2868818a73a22a 0f5b6736c3dde4ef c10b3aec968a3a0d | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
conversation-file-routes.ts 886671f08a696729 | File submission maps abort and admission errors before projecting a public response.
evaluation-candidates.ts 3a7dc8f61e0a5946 | Candidate lookup returns the same missing result for unavailable authority.
evaluation-candidates.ts 9a7da09f0c8d4b09 | The owner translates missing or contradictory evidence into a recovery refusal.
generative-kernel/commands.ts 27a0456b2ef049c9 | The command owner maps SQLite errors to storage failures.
generative-ui/internal-tools.ts 0f75a990ae4d4ffe | Cancellation propagates the exact abort reason from the context signal.
internal-agents/assistant-skill-resources.ts 7e699755f9d7019f 7e699755f9d7019f 7e699755f9d7019f | Skill loading filters private resource details before disclosure.
internal-agents/assistant-skill-resources.ts 55c8f30db951e25f 8dccf53ac14c11dc | Skill resource decoding reports a closed content error without forwarding private content.
internal-agents/assistant-skill-resources.ts f47b199c70c69d2b 0f75a990ae4d4ffe | Cancellation propagates the exact abort reason from the context signal.
internal-agents/assistant-tools.ts 0f75a990ae4d4ffe | Cancellation propagates the exact abort reason from the context signal.
internal-agents/gateway-provider.ts 6e7af28ae2a03270 | Gateway capture cancellation can take precedence over the provider exception.
internal-agents/gateway-provider.ts 9ff5d646137b2d2c | The internal provider maps a gateway failure to the existing agent code and message.
internal-agents/internal-context-evidence.ts 7e1b0b84a5e6c012 086f5b4813ffaf40 325f0bab50d53340 909ab8f778cc55e7 | Internal context hides unreadable retrieval evidence behind an unavailable source.
internal-agents/knowledge-manager-agent.ts e987a2c2b0f1bf58 | Timeout translation attaches a code with Object.assign after setting the cause.
internal-agents/rolling-context.ts afb9e0b64a4c560f 1e1f4f85469692d6 | Internal context hides unreadable retrieval evidence behind an unavailable source.
internal-agents/rolling-context.ts 862bdb483ae687a3 | Rolling context reports capacity exhaustion through its own refusal.
knowledge-operations.ts b9e35739cd14cb1f 1e712b49a61f2e94 8b2f29b9b791eb3a 583ca3c51ed70baf 03eaaaefd8f8b197 | The command owner classifies the original error using an operation-specific fallback.
knowledge-source-authority.ts 60af4fd5bfc0ee1d | Invalid Knowledge page evidence becomes the existing validation refusal without retaining parser details.
knowledge/memory-history.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/memory-history.ts 1bb9aaf91eab4c89 | The Memory reader hides denied or unavailable pages behind the same refusal.
knowledge/memory-maintenance.ts 4b824f2377fc989d 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook-agent-editing.ts 34641e80eba0e66a 5e9c1279f7ada0dc 933b6a46f4f69131 2d4888bbedae9cd4 7f7a265a5572dd44 5e9c1279f7ada0dc | Notebook editing reports a bounded script refusal without exposing source contents.
knowledge/notebook-agent-editing.ts 9ab7c85ae122cfdf | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook-portability.ts 9ab7c85ae122cfdf | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook-publication.ts 4b824f2377fc989d 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook-workspace-owner.ts b8096b3cd8d9f541 | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook-workspace-selection.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook.ts 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 927c03570b3a6dbb 4b824f2377fc989d 4b824f2377fc989d 685bc64ecac32d7a 4b824f2377fc989d 685bc64ecac32d7a 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/schema-application.ts 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/scoped-notebook-owner.ts 40557586983092cc | The scoped reader converts the deployment administrator refusal into its own access error.
knowledge/scoped-notebook-owner.ts 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/scoped-notebook-publication.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/source-pointers.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/source-publication.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/user-memory-agent-maintenance.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
lib/store.ts 60af4fd5bfc0ee1d 60af4fd5bfc0ee1d 60af4fd5bfc0ee1d 60af4fd5bfc0ee1d | Invalid Knowledge page evidence becomes the existing validation refusal without retaining parser details.
lib/store.ts b68c0ff7939ce844 b68c0ff7939ce844 7cfff40be45c0020 b68c0ff7939ce844 b68c0ff7939ce844 b68c0ff7939ce844 | The Knowledge owner treats unavailable Proposal authority as a recovery condition.
lib/store.ts 901a1bc9847fc180 | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
lib/store.ts e2bef7a026a05b7c | Artifact cleanup passes the failure list through its own constructor.
llm/gateway-decision.ts ddf5bc6153229c09 e2faf572b0cd0888 fc3e24de48e6c727 e2faf572b0cd0888 | The gateway transport exposes a closed decision failure classification.
llm/gateway-execution.ts d71cfb3baed437aa | Route exhaustion reports the final provider failure kind across multiple attempts.
llm/gateway-execution.ts 58985da8dedf34ec bd12a92b3502315d 32a0a85af8a53db9 d32cdcc330ad84e1 | The gateway constructor takes the original error directly and installs its own cause.
llm/gateway-routes.ts 1cb2cb0b1b523372 1cb2cb0b1b523372 1cb2cb0b1b523372 1cb2cb0b1b523372 | Gateway validation returns a uniform refusal without disclosing request bytes.
llm/gateway-routes.ts 0858558e5de6413e | The Gateway reports the request size limit without exposing the inference payload.
llm/gateway-routes.ts fbb50e034db84164 fbb50e034db84164 6e7af28ae2a03270 | The Gateway selects a classified admission, cutoff or provider failure before propagating it.
llm/gateway-routes.ts 64e1d49d56a213ce 64e1d49d56a213ce | The gateway preserves separate raw output authority, budget and cancellation signals.
llm/model-capture.ts 3d8237386d204dff 3d8237386d204dff 3d8237386d204dff 3d8237386d204dff 3d8237386d204dff | Capture failures use a closed error to avoid forwarding model data.
llm/pi-ai-client.ts 3ffadc89cca8d4c2 | Provider classification attaches the inference outcome to the original rejection.
llm/pi-ai-client.ts fbb50e034db84164 fbb50e034db84164 | The provider adapter attaches inference failure metadata before propagation.
llm/provider-subscription-accounts.ts a86b354c72c3507c a86b354c72c3507c | The subscription owner normalizes account failures before disclosure.
llm/provider-subscription-accounts.ts 4383d301b6ab4198 4ed319f41d4bda7a 53f56af58c0ada8d | The account owner normalizes subscription errors before propagation.
llm/provider-subscription-accounts.ts 062d6f9caef07780 | The account owner normalizes credential failures before disclosure.
llm/provider-subscription-accounts.ts 2e48521119223ba5 | The account owner unwraps this wrapper to the exact updater rejection in provider-subscription-accounts.ts at line 3341.
llm/provider-subscription-accounts.ts cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 cf451a179d6b8d72 | Account persistence hides private provider state behind a uniform error.
local-ai/operations.ts 2087769cbe433255 2087769cbe433255 | The operation owner classifies the caught error through its failure mapper.
local-ai/store.ts d2ab5c4a5dad9f4a | The local state reader reports corrupt state without exposing the stored payload.
local-ai/supervisor.ts 9e0b7ab087997c77 | The supervisor builds the established local service diagnostic from selected failure details.
material-operation-implementations.ts 3835788ee34a0be1 357c2dedbc9950b0 2e472e6eaf616460 8f94aa42ed158c18 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
material-operation-implementations.ts f6beb716cf3922ea | The owner adds refusal metadata with Object.assign after passing the caught cause to Error.
memory-operations.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
mode-entry-routes.ts 759e73a0f09c2cd4 1de0d5cdadeab961 bce41a34e661bed6 bce41a34e661bed6 7792e44fe9e030ba | Mode entry classifies the failed Task checkpoint through its recovery mapper.
mode-entry-routes.ts 315e72b779b75856 cac39c9989ed5d9d f5016878c6e212f7 288cb383143ee06a 315e72b779b75856 4ead29ee82ef9bf4 315e72b779b75856 7110dc6ea39ba1da 7110dc6ea39ba1da 51651a27c0720e98 d3554b58ea32e447 0445cffd6a1d95c3 e1440c811e764de8 | Task recovery uses the Mode owner to classify missing checkpoint evidence.
mode-entry-routes.ts c5b2b6ffd7535cb0 | Assistant terminal persistence closeout projects the fixed persistence failure after settlement.
mode-entry-routes.ts 5c3d9d7e6d538b28 | Mode entry maps provider command failures to its public response.
mode-entry-routes.ts 337fcea426c0c782 810a8428fb463e7a 7daed45b017103f8 bd0e39f698275f81 a2e52e2e4be8baee | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
native-listener-tls.ts 23a3f3cdcc48cb2e | Invalid TLS pairs use a fixed refusal to avoid exposing private key material.
notifications/attention.ts c004599ad5d9846f | Invalid attention input maps to the existing validation code.
operation-invocation.ts 8a9b5e30a11236f7 | Public operation classification can replace an unusable credential denial.
operation-resolvers.ts 6ce9513c631fa5cb b07ac826fdffc22d 27d2f51a26c1c385 27d2f51a26c1c385 | Authority checks return a denial without exposing the underlying evidence.
pending-request-operations.ts 5a82aea39cf6521e 1e41b44e10b470bd 3657f8e0cf3801e6 | The pending request owner assigns the public command failure code.
providers/vault-credential-resolver.ts d5599827d146ba61 | The provider adapter translates a vault refusal without exposing credential internals.
retrieval-knowledge-adapter.ts 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
runtime/administrator-cleanup-view.ts 341bc02f1e135807 | The cleanup view maps unreadable state to its unavailable response.
runtime/aep-snapshot-ledger.ts 9d5e3cce1bc8da24 | The snapshot error constructor already accepts the original failure directly.
runtime/agent-environment.ts 19dbe223fb18c386 | Agent preparation passes the published message through the deterministic refusal.
runtime/agent-environment.ts 645bd51c5b6e361a a421aac717e8b970 | Workspace source admission maps unavailable authority to a blocked source.
runtime/credential-helper-exchange.ts e1a42d6a35278a63 e1a42d6a35278a63 | The credential boundary deliberately returns a uniform refusal for malformed input.
runtime/filesystem-workspace-sync.ts 3f6362ea11935c2a 438c66c58846ac72 324622c9f04dd6e2 | Cleanup retains multiple failures in the aggregate. The primary failure can differ from the innermost caught error.
runtime/goal-task-policy-context.ts 93d71f1654fd3d85 | The policy owner reports unavailable authority without revealing its inputs.
runtime/harness-login-authority.ts e1a42d6a35278a63 e1a42d6a35278a63 | The credential boundary deliberately returns a uniform refusal for malformed input.
runtime/harness-login-selection.ts 85d6508087c7a77a 85d6508087c7a77a | Login selection redacts provider details behind an unavailable outcome.
runtime/nanohost-object-exchange.ts dac5e5c4a3f7b68e 1240b333a97bfd69 | The exchange delegates pre-enqueue failure construction to its transport owner.
runtime/nanohost-session-dispatch.ts 25d035762a0d2e43 138f79cf970c7b24 e1ae1276d2b39ce8 a8fad7c4a30331af 397160b1bb5788df 8d6cdad7c3e90a6c | Native session dispatch returns the effect transport status via its error factory.
runtime/nanohost-session-dispatch.ts abb369d4e51388b7 | Session dispatch exposes the existing normalized failure message across the host boundary.
runtime/openkit-work-mcp.ts 7a2c969e92daee0a | The operation adapter translates a domain refusal into its public code, status and message. Preserve the existing error projection.
runtime/orchestrator.ts c6c3848696927b92 | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
runtime/pending-request-flow.ts b6f1e4e39d0a3b11 | A missing request association must be reported as a recovery gap.
runtime/product-turn-start.ts 3d78a62f3bacdc52 | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
runtime/recurring-schedule-service.ts ada9a12dda31f947 | Schedule evaluation must preserve its existing hold result.
runtime/scheduler-admission-operations.ts 9028baf0ba1b4419 | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
runtime/scheduler-dispatch-loop.ts bea577d890c62150 | Dispatch preserves the accepted Worker final closeout hold.
runtime/scheduler-dispatch-loop.ts 6b1dfb636f48d660 | Preserve the Worker final closeout hold when acceptance has already occurred.
runtime/turn-executor-factory.ts f9e8478f86f9c8ec | Dispatch binding preserves a combined error if cleanup also fails.
runtime/turn-executor-factory.ts fbb50e034db84164 | Login departure rejects the pending caller and throws the same normalized failure.
runtime/turn-executor-factory.ts 1a6188b6623f7b6b | Cleanup retains multiple failures in the aggregate. The primary failure can differ from the innermost caught error.
runtime/turn-executor-factory.ts 95440235a02b34ae | The recovery error holds an aggregate containing both the initial and cleanup failures.
runtime/turn-executor-factory.ts 4ef3a1c3a76fca43 4ef3a1c3a76fca43 | The collection cause field is a domain classification and cannot carry the raw exception.
runtime/turn-executor-factory.ts bb24302ceb745ded | Turn execution translates departure and capture failures to the existing recovery signals.
runtime/turn-workspace-context.ts b8f9bfb86cc605bb b8f9bfb86cc605bb | Workspace source admission maps unavailable authority to a blocked source.
runtime/worker-artifact-credential-scan.ts 85d6508087c7a77a | The credential scan withholds scanned content on failure.
runtime/worker-environment-runtime-effects.ts 39c1873671ecb342 | Runtime effect verification reports an unproved outcome instead of asserting completion.
runtime/worker-governance-backend.ts 138b18066ef72d1c 138b18066ef72d1c | Context preparation reports an unavailable package without exposing sandbox data.
runtime/worker-governance-turn-executor.ts bdc20e271425b699 bdc20e271425b699 cb33f089d59eb809 | Worker submission holds and input recovery use dedicated lifecycle signals.
runtime/worker-governance-turn-executor.ts 82b59c4290d1e014 5b530b651d9621ce 070cc64c32d5a485 f7e130a87936beb4 de8fb3672a41596a ab854a4561c69505 79fa2ee77589f013 | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
runtime/worker-governance-turn-executor.ts fbb50e034db84164 fbb50e034db84164 | Turn admission attaches its classified validation failure to the Worker outcome.
runtime/worker-governance-turn-executor.ts e60422cc4de73d08 | Credential operations retain the combined primary and secondary failures for inspection.
runtime/worker-governance-turn-executor.ts 6e7af28ae2a03270 | A secondary failure preserves the primary outer error.
runtime/worker-governance-turn-executor.ts 07b1fc6f7a1b9d9f 2261e3d3361abc97 014917758d21059b 31390e13147e7f8a | Cleanup retains multiple failures in the aggregate. The primary failure can differ from the innermost caught error.
runtime/worker-governance-turn-executor.ts 5cc5f8ff32610415 | Preserve the selected Worker closeout hold or the original failure.
runtime/worker-governance-turn-executor.ts 857fdc1c10fc985f | Preserve the Worker final closeout hold when acceptance has already occurred.
runtime/worker-image-settlements-records.ts 08b958f41a8acef3 | The settlement reader signals a conflict for inconsistent image evidence.
runtime/worker-mcp-gateway.ts 53f56af58c0ada8d fbb50e034db84164 | MCP normalization retains upstream delivery and cancellation state.
runtime/worker-mcp-gateway.ts 5e43e77fd251b7b5 48d1380e0f981742 bd5e8e6fa8d07fe0 d05af2ef2ef4e711 bca998b68170da5e | MCP cleanup attaches upstream effect state to its recovery error.
runtime/worker-mcp-gateway.ts 81d955ccde83bb99 | The gateway maps discovery failures into MCP list errors.
runtime/worker-mcp-gateway.ts 9b3fc257c3c25390 9b3fc257c3c25390 | MCP normalization preserves the known upstream effect and cancellation classification.
runtime/worker-mcp-gateway.ts 3d0142071bcc69c9 | The MCP gateway builds its call failure from normalized protocol data.
runtime/worker-mcp-gateway.ts c1765f194f5e6c66 | MCP cleanup combines authorization and cleanup failures in one aggregate cause.
runtime/worker-raw-output.ts cd6c1753e3c39aca cd6c1753e3c39aca | The gateway preserves separate raw output authority, budget and cancellation signals.
runtime/worker-recovery.ts 602ecca5c605c278 e27230f3fb49ae4b 7ea52497266b0be3 | Worker recovery delegates missing checkpoint evidence to the proof refusal factory.
runtime/worker-transcript.ts 86242b53cd9b7b87 | Worker transcript validation reports contradictory authority via its recovery factory.
runtime/worker-turn-failure.ts d2d68e05a8e49152 | The recovery error holds an aggregate containing both the initial and cleanup failures.
runtime/worker-turn-failure.ts d31fadaa1ca445ac | Cleanup retains multiple failures in the aggregate. The primary failure can differ from the innermost caught error.
runtime/workspace-source-admission.ts 1060d0544bc616bf a2fae6f6a5baec5a 36f11b5e5dd6148d | Workspace source admission maps unavailable authority to a blocked source.
runtime/workspace-sync-operations.ts 03eaaaefd8f8b197 03eaaaefd8f8b197 bad50285a51d2010 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 16e869f7fe2e2094 03eaaaefd8f8b197 03eaaaefd8f8b197 | The command owner classifies the original error using an operation-specific fallback.
server-thread-operations.ts 2143ee27fc97fd88 6a59d1b8ea4c5028 | The operation adapter translates a domain refusal into its public code, status and message. Preserve the existing error projection.
skill-candidate-artifact.ts 5a70b7b9b3cec906 24707c526e899ed4 24707c526e899ed4 5a70b7b9b3cec906 | Skill intake maps source failures to its existing invalid or unavailable input result without carrying private source data.
storage/artifacts/artifact-version-records.ts 7b9b2da7d84f7179 | Artifact cleanup passes the failure list through its own constructor.
storage/artifacts/file-admission.ts ec3d7ebb4ce54d77 ec3d7ebb4ce54d77 | File admission maps native failures to bounded capacity and input refusals.
storage/artifacts/zip-snapshot.ts e2bef7a026a05b7c 7b9b2da7d84f7179 | Artifact cleanup passes the failure list through its own constructor.
storage/control-store-capability.ts 5227d4c8a3399e34 | The capability boundary reconstructs its typed refusal from the published message.
storage/control-store-checkpoints.ts 4dc437dec7dbe212 | Interrupted Worker retry preserves the checkpoint recovery classification.
storage/control-store-products.ts 98b9e64520eb0afc | The item delta protocol identifies the affected Turn in its refusal.
storage/control-store-worker-client.ts 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 62d144d76fb0b338 | Local predecessor, lifecycle-binding, registry, filesystem, or schema validation translates to the worker precondition refusal.
storage/control-store-worker-client.ts 3e246b24366ccd04 3e246b24366ccd04 3e246b24366ccd04 | Local admission, path, or input validation translates to the worker invalid-request refusal.
storage/control-store-worker-client.ts 64473ab2f8fc50d9 | Harness refusal construction passes the caught failure as its cause before metadata assignment.
storage/control-store-worker-client.ts 0c044062c394e475 c89fdfdeea0f81aa 68ca412c0615bf7c d17a368ed3fdaced e4b9a0530f55a1aa a50d8cbeed8a660e d17a368ed3fdaced fbdc9a76cd72165d e90f48c99a2d47a6 8dcc6964dfabf656 e44b586b243cf088 5e5e3319730b67af 933a7176e59479a7 732aec7b3991c9f0 4116b09b52484d0d 4f13b9512352405d bf01ce8b1c2f40e2 6e70ebc013e2753c 3af1569771b2c9a2 ea429eb9d5ad489d fbdc9a76cd72165d 5cf24292c163ab4e f9acd73c6d0e6df6 ee794a7cdb7a8b86 41f6430545bafbab 623442760d09215a 2d4b5e632ecd895c 50aeebb2bb47aa8e bf01ce8b1c2f40e2 74127d85db22aa97 fa9ec1f3a402329d 05b87917f995edaa f5de1cd6e32cf9ad 564ec4d408e9c6a7 e0ac163930cc6cbb 3417146a23db3263 b9e56958b8d35881 5e649cc9d8527bed 2ef32069f7e670dc bf01ce8b1c2f40e2 ec70c3eed4a2692c 8fb88bb912cfef9c 39361a845a0874c8 01e2537c39edc7dc 978d0fe2b04956d2 070b1b572ab7d476 e7918bf1f4cfd273 080f9cbdcc7fc048 ee38f582754968a9 c9fe622841d65ede d95db13e47f279ea 8b4db8f9f145570f 950491f4754499e9 e5cf9ddbae9cfb53 155fe2642e7e5355 b5f2cda9b8f2887c 023301d6f198afc9 ac6f4373bd75f975 73e08e8dbe127f39 b7de678f18d02fd4 5d032c46aaf0b4d7 f6866b1ce5590a21 a62295b8e8e3ba3c 91d6f49486093093 61a11e17cca73702 | Worker replies reconstruct typed domain refusals from the transport envelope. Preserve the wire boundary until those mappings migrate.
storage/control-store-worker-client.ts 94286704ce9bc7cd | The client reconstructs the EEXIST code from the domain response.
storage/control-store-worker-client.ts 6e7af28ae2a03270 | A secondary failure preserves the primary outer error.
storage/control-store-worker-client.ts 6beccecc67e4b44f | The worker client reconstructs the typed control capability failure from its wire details.
storage/control-store-worker-client.ts 0fb4feb0b3e56b23 c96fb38fadaef0b9 887e96847770354c | Worker transport reconstructs a domain refusal from wire data.
storage/control-store-worker.ts 15e2240b30401ca9 47f5147acfc8f114 ef16b905bea0d739 | Control storage maps native failures to existing admission, precondition and revision codes at the worker boundary.
storage/control-store-worker.ts 937844e2225ffc2e | Admission inspection aggregates the primary and cleanup failures when both occur.
storage/core-journal-native.ts 47f5147acfc8f114 | Control storage maps native failures to existing admission, precondition and revision codes at the worker boundary.
storage/evaluation-candidate-native.ts 9a7da09f0c8d4b09 | The owner translates missing or contradictory evidence into a recovery refusal.
storage/host-desired-obligations.ts 72b9cf5cca3f3e95 760c0cc2ce08194f 057aded190ada5c4 | Host obligation checks translate invalid journal facts to an integrity refusal.
storage/index-rebuild.ts a9b39e852f949dbb a9b39e852f949dbb c582c784389d2b16 | Retrieval returns an unavailable trace without exposing source evidence.
storage/knowledge-package/operations.ts 4b824f2377fc989d 53193f1e45135db7 | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
storage/migrate.ts 200ce508a7a2c6a1 ec7580217c69edb5 ec7580217c69edb5 | Control storage maps native failures to existing admission, precondition and revision codes at the worker boundary.
storage/nanohost-desired-objects-codecs.ts a434639688f0bedf 7eac8c7773312b4f | The desired object codec creates a typed decoding fault with its own options.
storage/nanohost-desired-objects-native.ts 9cfcd3785178edf5 | Desired object storage reports a typed host protocol refusal.
storage/nanohost-transport-owner.ts 48d2c11a1efd0053 | A stale host sequence maps to the transport refusal code.
storage/workspace-backup-bundle.ts 99eaaefba2bf551b | Bundle creation translates file admission errors into backup failure categories.
storage/workspace-file-records.ts b1fee17e4fd3932a d7c35e9e075298c5 | Workspace file reads translate inconsistent history into the timeline refusal.
storage/workspace-file-records.ts 87c1851d1b8a4b0c | The owner adds refusal metadata with Object.assign after passing the caught cause to Error.
storage/workspace-file-records.ts 047414c2ad36b816 | File publication unwraps the canonical publication error to its original failure.
storage/workspace-file-records.ts cc174cad567efbbb cc174cad567efbbb | The snapshot error constructor already accepts the original failure directly.
storage/workspace-recovery-decision-native.ts 89663fb0cacd308e 6cd431f94055d51b b9b717cc27ebb6bc c75260324237f485 95e5976d19203ed1 d734015d306d115e | Workspace recovery maps invalid retained records to its existing decision refusal.
storage/workspace-review-finish.ts 331bf97e53ef93dc | Review completion reports a changed base through the existing conflict result.
storage/workspace-stage-review-native.ts 5dc9044010627366 | Native stage review may translate the failure into a Review refusal.
storage/workspace-takeover-native.ts 061e0bab5f39b981 | Workspace takeover uses a refusal bound to the requested snapshot.
turn-operation-implementations.ts 969c16738e47a62f d6ace7208641ead8 0c5a2dfa68b83efa | Turn classification can return an owner refusal before using the fallback.
vault/codex-login-refresh.ts 795b2342d500fc35 | Raw provider and decoder failures may contain authentication JSON. Only a sanitized classification may escape.
vault/codex-login-refresh.ts fbb50e034db84164 | Login refresh sanitizes the provider failure to keep credential bytes private.
vault/vault-encrypted-file-backend.ts 0890d549132cc86b c74dd14e9480a343 0bf2747346b3b426 d60c40c4f2968d4f d60c40c4f2968d4f 172c91bd2e000962 37820a111327bcb3 172c91bd2e000962 1d2a0c715cd86d9d ca5c17cff31adc5c 95605c2d99632059 | The Vault backend controls which diagnostic may accompany its unavailable error.
vault/vault-encrypted-file-backend.ts 035e4be7de926e78 | The vault rejects unsupported reference state without disclosing encrypted file details.
vault/vault-encrypted-file-store.ts 11b2f772ff827145 fdf97473b2dcacf4 3d561fee0ed23a95 8349498972d7892e f915635a53961b8c 3dd5241efacdddb1 3760bc47f0039a4d 1d07fa0fbc5ca900 86392f41e357c4bf f97e59857d2a2582 | Vault format validation delegates cause handling to the encrypted store factory.
vault/vault-grant-requests.ts 27d2f51a26c1c385 | Authority checks return a denial without exposing the underlying evidence.
vault/vault-key-file.ts 2bc7e0c024f49dbd | The Vault key file owner handles cause options behind its secure read refusal.
vault/vault-operation-implementations.ts f3110efb5a8d2822 60f5071ac4c1636f | Credential operations retain the combined primary and secondary failures for inspection.
vault/vault-operation-implementations.ts 532bbec445b28206 4909237efd72e5a0 | Credential recovery wraps combined or sanitized evidence. Keep the credential boundary until its owner reviews raw cause retention.
vault/vault-store-directory.ts c6813efeb50600aa 6c2dede5e9c5d465 4e18cf4b9c3d8b5b | Vault directory validation uses the secure directory error factory.
worker-environments/worker-environment-activation.ts e221737d68e3f09f | Capture admission identifies the affected Workspace in its existing refusal.
worker-environments/worker-environment-activation.ts 4eae90e8890df7d3 4496845901673bd9 dc1f936b3ec60e16 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
worker-environments/worker-environment-operations.ts 19b696ee97d75fcf 19b696ee97d75fcf | Environment purge uses its decision error mapper to preserve refusal semantics.
worker-environments/worker-environment-preparation.ts 12e8a7edf13bde40 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
worker-environments/worker-environment-preparation.ts 1a7a58f1e86deabb | The preparation owner classifies invalid candidate content via its conflict factory.
worker-mcp-routes.ts 5f64ecb1ff0e295d | MCP admission projects the error onto the protocol refusal before throwing.
worker-mcp-routes.ts 7d153e1a498401aa 7d153e1a498401aa | MCP routing reports server unavailability without disclosing internal transport errors.
worker-mcp-routes.ts 0602ad671e46beab 7d0a4a5c97ee7e31 0602ad671e46beab | The MCP protocol adapter reconstructs a normalized refusal. Preserve its existing wire and diagnostic handling.
worker-mcp-routes.ts d7e09ac99161f358 c9d6e6a57d30beaa 47075af53544671a | MCP finalization picks the terminal failure after recording the call outcome.
worker-mcp-routes.ts 5336706aa7138e0e edfee124a8c7384b | MCP publication retains the completed call outcome in its terminal failure.
worker-mcp-routes.ts f75f9a855f420dfd f75f9a855f420dfd ec9800630d06ad6e | MCP cleanup combines authorization and cleanup failures in one aggregate cause.
worker-mcp-routes.ts 2ff7bfbcd23fd059 bb7786fff0a41260 f23b321e947037e0 849815429fe01184 | MCP routing installs a non-enumerable diagnostic cause after constructing the protocol refusal.
worker-mcp-routes.ts 1fbdc97f3ffbfad0 | A started MCP call preserves its failure while pre-start errors use the admission mapper.
worker-mcp-routes.ts 5c8839e4f78d8488 | MCP admission classifies failures before execution starts.
workspace-materials.ts 2507229a4d7d0147 d34411694353f452 7f97069d9dce2f9b a2dc1c456ad6b43f | The Material owner attaches recovery status through its refusal factory.
workspace/repository-supply.ts 839ecdd1341aa6a7 | Repository acquisition delegates policy classification to the supply owner.
`
    .trim()
    .split('\n')
    .filter(Boolean)
    .flatMap((row) => {
      const [sites, reason] = row.split(' | ');
      const [path, ...hashes] = sites.split(' ');
      return hashes.map((hash) => [`${path}#${hash}`, reason]);
    });
}
