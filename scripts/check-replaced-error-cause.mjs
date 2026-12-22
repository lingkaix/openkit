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
administration/mcp-discovery-preview.ts 5ec5e8559136642f | Preview cleanup preserves a preceding unknown commit outcome.
auth/admin-recovery.ts f55b6bb17b78fad2 f55b6bb17b78fad2 f55b6bb17b78fad2 f55b6bb17b78fad2 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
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
conversation-file-body.ts dc0959f269478675 | Conversation file decoding maps malformed input to the framing refusal.
generative-ui/internal-tools.ts 0f75a990ae4d4ffe | Cancellation propagates the exact abort reason from the context signal.
internal-agents/gateway-provider.ts 9ff5d646137b2d2c | The internal provider maps a gateway failure to the existing agent code and message.
knowledge/notebook-portability.ts 9ab7c85ae122cfdf | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook-workspace-selection.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/notebook.ts 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 4b824f2377fc989d 927c03570b3a6dbb 4b824f2377fc989d 4b824f2377fc989d 685bc64ecac32d7a 4b824f2377fc989d 685bc64ecac32d7a 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
knowledge/source-pointers.ts 4b824f2377fc989d | Notebook validation collapses storage and parser failures to owner codes. Preserve the existing recovery and conflict mapping.
llm/gateway-decision.ts ddf5bc6153229c09 e2faf572b0cd0888 fc3e24de48e6c727 e2faf572b0cd0888 | The gateway transport exposes a closed decision failure classification.
llm/gateway-execution.ts d71cfb3baed437aa | Route exhaustion reports the final provider failure kind across multiple attempts.
llm/gateway-execution.ts 58985da8dedf34ec bd12a92b3502315d 32a0a85af8a53db9 d32cdcc330ad84e1 | The gateway constructor takes the original error directly and installs its own cause.
llm/gateway-routes.ts 1cb2cb0b1b523372 1cb2cb0b1b523372 1cb2cb0b1b523372 1cb2cb0b1b523372 | Gateway validation returns a uniform refusal without disclosing request bytes.
llm/gateway-routes.ts 0858558e5de6413e | The Gateway reports the request size limit without exposing the inference payload.
llm/gateway-routes.ts fbb50e034db84164 fbb50e034db84164 6e7af28ae2a03270 | The Gateway selects a classified admission, cutoff or provider failure before propagating it.
llm/gateway-routes.ts 64e1d49d56a213ce 64e1d49d56a213ce | The gateway preserves separate raw output authority, budget and cancellation signals.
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
native-listener-tls.ts 23a3f3cdcc48cb2e | Invalid TLS pairs use a fixed refusal to avoid exposing private key material.
operation-admission.ts d3cd70f28cb711a0 ccf9a3507de617ef | Public operation classification can replace an unusable credential denial.
pending-request-operations.ts 5a82aea39cf6521e 1e41b44e10b470bd 3657f8e0cf3801e6 | The pending request owner assigns the public command failure code.
runtime/aep-snapshot-ledger.ts 9d5e3cce1bc8da24 | The snapshot error constructor already accepts the original failure directly.
runtime/agent-environment.ts 19dbe223fb18c386 | Agent preparation passes the published message through the deterministic refusal.
runtime/agent-environment.ts 645bd51c5b6e361a a421aac717e8b970 | Workspace source admission maps unavailable authority to a blocked source.
runtime/filesystem-workspace-sync.ts 3f6362ea11935c2a 438c66c58846ac72 324622c9f04dd6e2 | Cleanup retains multiple failures in the aggregate. The primary failure can differ from the innermost caught error.
runtime/goal-task-policy-context.ts 93d71f1654fd3d85 | The policy owner reports unavailable authority without revealing its inputs.
runtime/harness-login-authority.ts e1a42d6a35278a63 e1a42d6a35278a63 | The credential boundary deliberately returns a uniform refusal for malformed input.
runtime/nanohost-object-exchange.ts dac5e5c4a3f7b68e 1240b333a97bfd69 | The exchange delegates pre-enqueue failure construction to its transport owner.
runtime/nanohost-session-dispatch.ts 25d035762a0d2e43 138f79cf970c7b24 e1ae1276d2b39ce8 a8fad7c4a30331af 397160b1bb5788df 8d6cdad7c3e90a6c | Native session dispatch returns the effect transport status via its error factory.
runtime/nanohost-session-dispatch.ts abb369d4e51388b7 | Session dispatch exposes the existing normalized failure message across the host boundary.
runtime/orchestrator.ts c6c3848696927b92 | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
runtime/scheduler-admission-operations.ts 9028baf0ba1b4419 | Turn admission translates validation and capacity failures to client status codes. Defer changing those response paths to the Turn owner.
runtime/turn-workspace-context.ts b8f9bfb86cc605bb b8f9bfb86cc605bb | Workspace source admission maps unavailable authority to a blocked source.
runtime/worker-artifact-credential-scan.ts 85d6508087c7a77a | The credential scan withholds scanned content on failure.
runtime/worker-environment-runtime-effects.ts 39c1873671ecb342 | Runtime effect verification reports an unproved outcome instead of asserting completion.
runtime/worker-governance-backend.ts 138b18066ef72d1c 138b18066ef72d1c | Context preparation reports an unavailable package without exposing sandbox data.
runtime/worker-mcp-gateway.ts 53f56af58c0ada8d fbb50e034db84164 | MCP normalization retains upstream delivery and cancellation state.
runtime/worker-mcp-gateway.ts 5e43e77fd251b7b5 48d1380e0f981742 bd5e8e6fa8d07fe0 d05af2ef2ef4e711 | MCP cleanup attaches upstream effect state to its recovery error.
runtime/worker-mcp-gateway.ts 81d955ccde83bb99 | The gateway maps discovery failures into MCP list errors.
runtime/worker-mcp-gateway.ts 9b3fc257c3c25390 9b3fc257c3c25390 | MCP normalization preserves the known upstream effect and cancellation classification.
runtime/worker-mcp-gateway.ts c1765f194f5e6c66 | MCP cleanup combines authorization and cleanup failures in one aggregate cause.
runtime/worker-transcript.ts 86242b53cd9b7b87 | Worker transcript validation reports contradictory authority via its recovery factory.
runtime/workspace-source-admission.ts 1060d0544bc616bf a2fae6f6a5baec5a 36f11b5e5dd6148d | Workspace source admission maps unavailable authority to a blocked source.
runtime/workspace-sync-operations.ts 03eaaaefd8f8b197 03eaaaefd8f8b197 bad50285a51d2010 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 03eaaaefd8f8b197 16e869f7fe2e2094 03eaaaefd8f8b197 03eaaaefd8f8b197 | The command owner classifies the original error using an operation-specific fallback.
storage/artifacts/zip-snapshot.ts 7b9b2da7d84f7179 | Artifact cleanup passes the failure list through its own constructor.
storage/migrate.ts 200ce508a7a2c6a1 ec7580217c69edb5 ec7580217c69edb5 | Control storage maps native failures to existing admission, precondition and revision codes at the worker boundary.
storage/nanohost-desired-objects-codecs.ts a434639688f0bedf 7eac8c7773312b4f | The desired object codec creates a typed decoding fault with its own options.
storage/nanohost-transport-owner.ts 48d2c11a1efd0053 | A stale host sequence maps to the transport refusal code.
storage/workspace-backup-bundle.ts 99eaaefba2bf551b | Bundle creation translates file admission errors into backup failure categories.
storage/workspace-file-records.ts 87c1851d1b8a4b0c | The owner adds refusal metadata with Object.assign after passing the caught cause to Error.
storage/workspace-file-records.ts 047414c2ad36b816 | File publication unwraps the canonical publication error to its original failure.
storage/workspace-file-records.ts cc174cad567efbbb cc174cad567efbbb | The snapshot error constructor already accepts the original failure directly.
storage/workspace-stage-review-native.ts 5dc9044010627366 | Native stage review may translate the failure into a Review refusal.
vault/codex-login-refresh.ts 795b2342d500fc35 | Raw provider and decoder failures may contain authentication JSON. Only a sanitized classification may escape.
vault/codex-login-refresh.ts fbb50e034db84164 | Login refresh sanitizes the provider failure to keep credential bytes private.
vault/vault-encrypted-file-backend.ts 0890d549132cc86b c74dd14e9480a343 0bf2747346b3b426 d60c40c4f2968d4f d60c40c4f2968d4f 172c91bd2e000962 37820a111327bcb3 172c91bd2e000962 1d2a0c715cd86d9d ca5c17cff31adc5c 95605c2d99632059 | The Vault backend controls which diagnostic may accompany its unavailable error.
vault/vault-encrypted-file-backend.ts 035e4be7de926e78 | The vault rejects unsupported reference state without disclosing encrypted file details.
vault/vault-encrypted-file-store.ts 11b2f772ff827145 fdf97473b2dcacf4 3d561fee0ed23a95 8349498972d7892e f915635a53961b8c 3dd5241efacdddb1 3760bc47f0039a4d 1d07fa0fbc5ca900 86392f41e357c4bf f97e59857d2a2582 | Vault format validation delegates cause handling to the encrypted store factory.
vault/vault-key-file.ts 2bc7e0c024f49dbd | The Vault key file owner handles cause options behind its secure read refusal.
vault/vault-operation-implementations.ts 532bbec445b28206 4909237efd72e5a0 | Credential recovery wraps combined or sanitized evidence. Keep the credential boundary until its owner reviews raw cause retention.
vault/vault-store-directory.ts c6813efeb50600aa 6c2dede5e9c5d465 4e18cf4b9c3d8b5b | Vault directory validation uses the secure directory error factory.
worker-environments/worker-environment-operations.ts 19b696ee97d75fcf 19b696ee97d75fcf | Environment purge uses its decision error mapper to preserve refusal semantics.
worker-environments/worker-environment-preparation.ts 12e8a7edf13bde40 | The owner reports a recovery requirement via a factory with domain-specific diagnostic options.
worker-environments/worker-environment-preparation.ts 1a7a58f1e86deabb | The preparation owner classifies invalid candidate content via its conflict factory.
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
