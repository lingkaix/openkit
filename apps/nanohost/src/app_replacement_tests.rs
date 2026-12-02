//! Runtime replacement and provider claims through real Native owners and the SDK.

use crate::credential_slots::{
    CredentialSelectionContext, CredentialSlot, SlotPairPaths, SlotWriteMaterial,
    write_credential_slot,
};
use crate::epoch_coordinator::{EpochCoordinator, EpochFault};
use crate::nanocore_session::{TlsTrustMaterial, prepare_verified_session_transport};
use crate::openshell_client::{WorkerBootstrapCompletion, WorkerBootstrapMonitor};
use crate::sandbox_bridge::OpenSandboxBridge;
use serde::Deserialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::net::TcpStream;
use tokio::process::{Child, ChildStdout, Command};

/// Unknown shim Start must enter the existing Epoch fence without name-delete compensation.
#[test]
fn a5_unconfirmed_start_fences_without_delete_or_writer_release() {
    use crate::environment_provider::LifecycleEffectError;
    use crate::openshell_address::OriginalPlacement;
    use crate::openshell_client::tests::{ProviderTlsFixture, on_create_fixture_stack};
    use crate::openshell_client::{
        LifecycleEffectKind, LifecycleEffectRequest, WorkerBootstrapRequest,
    };

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = FixtureRoot(std::env::temp_dir().join(format!(
                "openkit-a5-start-fence-{}-{}", std::process::id(),
                SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
            )));
                std::fs::create_dir(&root.0).unwrap();
                let (mut coordinator, _) = EpochCoordinator::collection_fixture(&root.0);
                // Fixed spec-57 vector, independent of the recipient's address mapper.
                let address = "nh-keplbp5c6sa3ohuf";
                let storage_ref = "wst_019af584-1111-7abc-8123-456789abcdef";
                let create_attempt = "attempt_019af584-2222-7abc-8123-456789abcdef";
                let native_id = "native-id";
                let store = crate::persistent_volume::tests::test_store(&root.0.join("volumes"));
                let (_, volume) = crate::persistent_volume::tests::stored_association(&store, storage_ref, address, 1);
                let worktree = volume.join("worktrees/slotA");
                std::fs::create_dir_all(&worktree).unwrap();
                let retained = worktree.join("retained");
                std::fs::write(&retained, b"original bytes").unwrap();
                let held = coordinator.inspect_storage(storage_ref, 1);
                assert_eq!(held["state"], "attached");
                assert_eq!(held["attachment"]["sandboxId"], address);
                assert_eq!(held["attachment"]["generation"], 1);
                let assert_writer_held = |observed: Value| {
                    // Live capacity can change independently of this writer's retained attachment.
                    assert_eq!(observed["state"], held["state"]);
                    assert_eq!(observed["attachment"], held["attachment"]);
                };
                coordinator.fixture_invalidation_reports(&root.0);
                let tls = ProviderTlsFixture::new();
                let budget = Duration::from_secs(20);
                let deadline = tokio::time::Instant::now() + budget;
                let deadline_text = prost_types::Timestamp::from(SystemTime::now() + budget).to_string();
                let mut record = serde_json::json!({
                    "schemaVersion": 1,
                    "sandboxRuntimeId": "sbxi_019af584-1234-7abc-8123-456789abcdef",
                    "runtimeTargetId": "fixture-original-target",
                    "originHostEpochId": coordinator.physical_epoch(),
                    "storageRef": storage_ref,
                    "writerGeneration": 1,
                    "providerGatewayRef": tls.gateway_ref,
                    "providerWorkspace": "original-workspace",
                    "providerAddress": address,
                    "providerMappingVersion": 1,
                    "createAttemptId": create_attempt,
                    "createOperationId": "original-create",
                    "createPayloadDigest": format!("sha256:{}", "a".repeat(64)),
                    "createPrincipalRef": tls.principal_ref,
                    "createDeadline": deadline_text,
                    "providerRequestUuid": null,
                    "providerNativeId": null,
                    "releaseProofRef": null,
                });
                let receiver = tls.receiver("incarnation-carry-start-unavailable", Some(record.clone())).await;
                let mut client = tls.provider("different-current-workspace");
                tls.connect(&mut client, &receiver).await.unwrap();
                client.provider_readiness().await.unwrap();
                coordinator.fixture_bound_gateway(client);
                let create = LifecycleEffectRequest::new(
                    "original-create",
                    create_attempt,
                    address,
                    LifecycleEffectKind::CreateSandbox,
                );
                let created = coordinator
                    .execute_lifecycle_effect(
                        &create,
                        Some(openshell_sdk::SandboxSpec {
                            name: Some(address.into()),
                            image: Some("fixture-image".into()),
                            ..Default::default()
                        }),
                        Some(openshell_sdk::raw::proto::SandboxPolicy::default()),
                        Vec::new(),
                        None,
                        (&OriginalPlacement::from_record(&record).unwrap(), Some(deadline)),
                    )
                    .unwrap();
                assert_eq!(created.state, address);
                // Model the committed binding after exact SDK Create/Get evidence. This fixture does not grant a Core effect or write A4.
                record["providerNativeId"] = native_id.into();
                let bound = OriginalPlacement::from_record(&record).unwrap();
                let open = LifecycleEffectRequest::new(
                    "original-open",
                    "fixture-integration-binding",
                    address,
                    LifecycleEffectKind::OpenBridge,
                );
                let result = coordinator.execute_lifecycle_effect(
                    &open,
                    None,
                    None,
                    Vec::new(),
                    Some(WorkerBootstrapRequest {
                        sandbox_id: native_id.into(),
                        request_id: "original-open".into(),
                        sandbox_integration_binding_ref: "fixture-integration-binding".into(),
                        sandbox_binding_ref: "fixture-sandbox-binding".into(),
                    }),
                    (&bound, None),
                );
                assert!(matches!(result, Err(LifecycleEffectError::Epoch(EpochFault::MemberExited(None)))));
                assert_writer_held(coordinator.inspect_storage(storage_ref, 1));
                assert!(root.0.join("fence-started").exists());
                assert_eq!(std::fs::read(&retained).unwrap(), b"original bytes");
                drop(coordinator);
                let reopened = crate::persistent_volume::tests::test_store(&root.0.join("volumes"));
                assert_writer_held(reopened.inspect(storage_ref, 1));
                assert_eq!(std::fs::read(&retained).unwrap(), b"original bytes");
                assert_eq!(receiver.delete_arrivals(), 0, "unknown Start must not send a Delete, even with a rejected selector");
                let methods: Vec<_> = receiver
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(method, _)| method.clone())
                    .collect();
                assert_eq!(
                    methods,
                    ["Health", "CreateSandbox", "GetSandbox", "GetSandbox", "ExecSandbox"],
                    "unknown Start must follow exact Carry inspection and must not authorize a compensating Delete"
                );
                receiver.peer.abort();
                if let Err(error) = receiver.peer.await {
                    assert!(error.is_cancelled(), "Gateway peer failed: {error}");
                }
            });
    });
}

/// Actual admitted Native setup and public transitions used by the SDK seam tests.
/// The mapping-only collision fault follows A4.8; no canonical record or result is fabricated.
const NATIVE_PROVIDER_FIXTURE: &str = r###"// Native-to-SDK fixture; all values below are non-secret test premises.
// Uses the existing admitted owners and real fresh baselines. All values are non-secret fixtures.
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
const [core, root, collisionMode] = process.argv.slice(2);
const load = (path) => import(pathToFileURL(join(core, 'src', path + '.ts')).href);
const require = createRequire(join(core, 'package.json'));
const Database = require('better-sqlite3');
// Same v1-preimage-only fault as the accepted A4.8 witness; identity entropy and SQL stay real.
const collisionProbe = new SharedArrayBuffer(10 + 41 + 41);
if (collisionMode) {
 const threads = require('node:worker_threads');
 const Worker = threads.Worker;
 threads.Worker = class extends Worker {
  constructor(filename, options) {
   super(`
    const {workerData} = require('node:worker_threads');
    const crypto = require('node:crypto');
    const createHash = crypto.createHash;
    const domain = Buffer.from('openkit/openshell-sandbox-name/v1\\0', 'ascii');
    crypto.createHash = function(algorithm, ...options) {
     const hash = createHash.call(this, algorithm, ...options);
     if (algorithm !== 'sha256') return hash;
     const update = hash.update, digest = hash.digest;
     let bytes = Buffer.alloc(0);
     hash.update = function(data, encoding) {
      if (bytes !== null) {
       const part = typeof data === 'string' ? Buffer.from(data, encoding) : Buffer.from(data);
       bytes = bytes.length + part.length <= domain.length + 41 ? Buffer.concat([bytes, part]) : null;
      }
      return update.call(this, data, encoding);
     };
     hash.digest = function(encoding) {
      const result = digest.call(this);
      if (bytes?.length === domain.length + 41 && bytes.subarray(0, domain.length).equals(domain)) {
       const id = bytes.subarray(domain.length);
       const first = Buffer.from(workerData.probe, 10, 41), prefix = Buffer.from(workerData.probe, 0, 10);
       if (first[0] === 0) { id.copy(first); result.copy(prefix, 0, 0, 10); }
       else if (!first.equals(id)) { id.copy(Buffer.from(workerData.probe, 51, 41)); }
       prefix.copy(result, 0);
      }
      return encoding ? result.toString(encoding) : result;
     };
     return hash;
    };
    require('node:module').syncBuiltinESMExports();
    if (workerData.script) eval(workerData.script);
    else import(workerData.entry);
   `, { ...options, eval: true, workerData: { entry: options?.eval ? undefined : typeof filename === 'string' ? pathToFileURL(filename).href : filename.href, script: options?.eval ? filename : undefined, probe: collisionProbe } });
  }
 };
 syncBuiltinESMExports();
}
const { openCoreDb, openWorkspaceDb, serverStoragePath } = await load('storage/db');
const { applyMigrations, applyScopedMigrations } = await load('storage/migrate');
const { openAdmittedTestNanoHost } = await load('test-support/admitted-nanohost');
const { getControlStoreWorkerClient, shutdownControlStoreWorkerClient } = await load('storage/control-store-worker-client');
const { nativeProductScope } = await load('storage/workspace-file-records');
const { testEntityId } = await load('test-support/entity-ids');
const { ensureLocalUser } = await load('test-support/local-user');
const { recordWorkspaceOwnerMembership } = await load('workspace-membership');
const { createTestQueueEntry } = await load('test-support/scheduler-admissions');
const { createSchedulerExecutionAttempt, requireSchedulerExecutionAttempt } = await load('runtime/execution-attempt-records');
const { prepareWorkerStorageContributor, getWorkerStoragePlacement, listHeldWorkerStoragePlacements, getWorkerStorageBinding } = await load('runtime/worker-storage-binding-records');
const { bindWorkerStoragePlacementNativeId, createAndReserveWorkerStorageAttachment, releaseWorkerStorageAttachment } = await load('runtime/worker-storage-bindings');
const { getNanoHostRuntimeTarget } = await load('runtime/nanohost-runtime-target-records');
const coreDb = openCoreDb(root);
applyMigrations(coreDb);
let admitted = await openAdmittedTestNanoHost(coreDb);
const path = serverStoragePath(root, 'nanohost');
const now = '2026-11-20T00:00:00.000Z';
const workspaceId = testEntityId('ws', 'a5-native-workspace');
const threadId = testEntityId('th', 'a5-native-thread');
const userId = ensureLocalUser(coreDb);
recordWorkspaceOwnerMembership({ coreDb, workspaceId, ownerUserId: userId });
const workspace = openWorkspaceDb(root, workspaceId);
applyScopedMigrations(workspace);
workspace.sqlite.close();
const targetId = 'a5-original-target';
const epoch = testEntityId('hepoch', 'a5-native-epoch');
const setup = new Database(path, { fileMustExist: true });
setup.prepare(`INSERT INTO nanohost_runtime_targets (
 target_id, identity_id, deployment_id, connection_generation, predecessor_fenced,
 ready, fresh_empty, physical_epoch, observed_at, slot_count
) VALUES (?, ?, 'a5-fixture-deployment', 1, 1, 1, 1, ?, ?, 1)`)
 .run(targetId, testEntityId('host', 'a5-native-host'), epoch, now);
setup.close();
const entry = await createTestQueueEntry(coreDb, {
 workspaceId, threadId, backendId: 'nanohost', queueEntryId: 'a5-original-queue',
 requestedAgentId: 'agent_worker', text: 'Reserve the original A5 provider claim.',
 triggerActor: { kind: 'user', id: userId }, turnId: testEntityId('tu', 'a5-native-turn'),
});
const attempt = createSchedulerExecutionAttempt(coreDb, { entry, preparationInput: { admission: entry } });
const storageRef = testEntityId('wst', 'a5-native-storage');
const facts = {
 kind: 'create-and-reserve', storageRef, expectedRevision: 1,
 agentSessionId: testEntityId('as', 'a5-native-session'), deploymentId: 'a5-fixture-deployment',
 layout: { family: 'openkit-worker', version: '1', uid: 1000, gid: 1000, workingDirectory: '/workspace', platform: { architecture: 'amd64', os: 'linux' }, targets: [{ target: '/workspace' }] },
 now, purpose: 'work', responsibleUserId: userId, runtimeTargetId: targetId, threadId, workspaceId,
};
const contributor = prepareWorkerStorageContributor({ storageRef, workspaceId, contributors: [] }, { ...facts, authorizeContributor: () => true }, now, 1);
const placement = {
 target: { identityId: testEntityId('host', 'a5-native-host'), deploymentId: 'a5-fixture-deployment', connectionGeneration: 1, originHostEpochId: epoch },
 createAttemptId: attempt.attemptId, createOperationId: 'a5-original-create',
 createPayloadDigest: 'sha256:' + 'a'.repeat(64), createPrincipalRef: 'a5-fixture-principal',
 createDeadline: '2026-11-20T01:00:00.000Z', providerGatewayRef: 'a5-original-gateway',
 providerWorkspace: 'original-workspace', providerMappingVersion: 1,
 providerRequestUuid: '00000000-0000-4000-8000-000000000001',
 projection: { sandboxBindingRef: 'a5-original-binding', sandboxIntegrationBindingRef: 'a5-original-integration', sandboxCompatibilityKey: 'sha256:' + 'b'.repeat(64), imageDigest: 'sha256:' + 'c'.repeat(64), environmentClass: 'shared-worker', maxOpenSessions: 64, maxHarnesses: 8, maxActiveTurns: 1 },
};
const reserved = await admitted.value.owner.writeStorageAttachment({ ...facts, authorizedContributorRefs: [contributor.contributorRef], placement }, {
 attemptId: attempt.attemptId,
 verifyBeforePost: () => requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
});
/** Rejoins the actual acknowledged owners after every joined worker shutdown. */
async function reopen() {
 await shutdownControlStoreWorkerClient();
 admitted = await openAdmittedTestNanoHost(coreDb);
 const scope = nativeProductScope(root, { kind: 'workspace', workspaceId });
 await getControlStoreWorkerClient().open({ database: `workspace:${scope.path}`, path: scope.path, dataRoot: root, create: false, initialize: 'workspace', productOwner: scope.owner, contentMount: scope.contentMount });
}
/** Reads original-key and held-namespace facts independently from the retained Native bytes. */
function observe() {
 const reader = new Database(path, { readonly: true, fileMustExist: true });
 try {
  const original = getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: attempt.attemptId });
  assert(original);
  const held = listHeldWorkerStoragePlacements({ sqlite: reader }, original);
  assert.equal(held.length, 1);
  const template = reader.prepare('SELECT image_digest AS imageDigest FROM sandbox_runtime_records WHERE create_attempt_id = ?').get(attempt.attemptId);
  return { original, held, template, binding: getWorkerStorageBinding({ sqlite: reader }, { storageRef }) };
 } finally { reader.close(); }
}
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
await reopen();
emit({ stage: 'reserved-reopened', ...observe() });
for await (const line of createInterface({ input: process.stdin })) {
 const command = JSON.parse(line);
 if (command.kind === 'bind-native') {
  const original = observe().original;
  await bindWorkerStoragePlacementNativeId(coreDb, { original, providerNativeId: command.nativeId }, {
   attemptId: attempt.attemptId, read: admitted.value.owner.read, write: admitted.value.owner.writeStorageAttachment,
  });
  await reopen();
  emit({ stage: 'bound-reopened', ...observe() });
 } else if (command.kind === 'bind-native-lost-result') {
  const lost = new Error('fixture bind caller result loss');
  let acknowledged = 0;
  try {
   await bindWorkerStoragePlacementNativeId(coreDb, { original: command.original, providerNativeId: command.nativeId }, {
    attemptId: attempt.attemptId, read: admitted.value.owner.read,
    write: async (input, authority) => {
     await admitted.value.owner.writeStorageAttachment(input, authority);
     acknowledged++;
     // Drop only delivery to the public caller, after the actual Native FULL acknowledgement.
     throw lost;
    },
   });
   assert.fail('the caller result must be lost');
  } catch (error) { if (error !== lost) throw error; }
  await reopen();
  emit({ stage: 'binding-result-lost-reopened', acknowledged, ...observe() });
 } else if (command.kind === 'probe-native-binding') {
  let acknowledged = 0, refusal = null;
  try {
   await bindWorkerStoragePlacementNativeId(coreDb, { original: command.original, providerNativeId: command.nativeId }, {
    attemptId: attempt.attemptId, read: admitted.value.owner.read,
    write: async (input, authority) => {
     const result = await admitted.value.owner.writeStorageAttachment(input, authority);
     acknowledged++;
     return result;
    },
   });
  } catch (error) { if (error.code !== 'storage_fenced') throw error; refusal = error.code; }
  // Known refusals use a fresh independent reader; restart after acknowledged writes.
  if (refusal === null) await reopen();
  emit({ stage: 'binding-probed', acknowledged, refusal, ...observe() });
 } else if (command.kind === 'mark-unknown') {
  await admitted.value.owner.writeStorageAttachment({ kind: 'mark-unknown', storageRef, expectedRevision: reserved.revision, attachmentGeneration: reserved.attachmentGeneration, now }, {
   attemptId: attempt.attemptId, verifyBeforePost: () => requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open',
  });
  await reopen();
  emit({ stage: 'unknown-reopened', ...observe() });
 } else if (command.kind === 'release-observed-miss') {
  const before = observe().binding;
  let posts = 0, admissionChecks = 0, acknowledged = 0, refusal;
  try {
   await releaseWorkerStorageAttachment(coreDb, {
    storageRef, attachmentGeneration: before.attachmentGeneration, expectedRevision: before.revision,
    sandboxBindingRef: before.currentSandboxBindingRef, cleanupProved: command.cleanupProved === true, now,
   }, async (input) => {
    assert.equal(input.kind, 'release');
    posts++;
    const result = await admitted.value.owner.writeStorageAttachment(input, {
     attemptId: attempt.attemptId,
     verifyBeforePost: () => { admissionChecks++; return requireSchedulerExecutionAttempt(coreDb, attempt.attemptId).phase === 'open'; },
    });
    acknowledged++;
    return result;
   });
  } catch (error) { refusal = error.code === 'storage_fenced' ? 'storage_fenced' : 'unavailable'; }
  await reopen();
  emit({ stage: 'release-reopened', posts, admissionChecks, acknowledged, refusal, ...observe() });
 } else if (command.kind === 'collide') {
  assert(collisionMode);
  const first = observe().original;
  await shutdownControlStoreWorkerClient();
  const secondTargetId = 'a5-collision-target';
  const secondEpoch = testEntityId('hepoch', 'a5-collision-epoch');
  const setup = new Database(path, { fileMustExist: true });
  setup.prepare('UPDATE nanohost_runtime_targets SET ready = 0 WHERE target_id = ?').run(targetId);
  setup.prepare(`INSERT INTO nanohost_runtime_targets (target_id,identity_id,deployment_id,connection_generation,predecessor_fenced,ready,fresh_empty,physical_epoch,observed_at,slot_count) VALUES (?,?,'a5-collision-deployment',2,1,1,1,?,?,1)`)
   .run(secondTargetId, testEntityId('host', 'a5-collision-host'), secondEpoch, now);
  const target = getNanoHostRuntimeTarget({ sqlite: setup }, secondTargetId);
  setup.close();
  await reopen();
  const secondThread = testEntityId('th', 'a5-collision-thread');
  const entry = await createTestQueueEntry(coreDb, { workspaceId, threadId: secondThread, backendId: 'nanohost', queueEntryId: 'a5-collision-queue', requestedAgentId: 'agent_worker', text: 'Reserve the distinct A5 collision contender.', triggerActor: { kind: 'user', id: userId }, turnId: testEntityId('tu', 'a5-collision-turn') });
  const secondAttempt = createSchedulerExecutionAttempt(coreDb, { entry, preparationInput: { admission: entry } });
  let secondStorageRef, posts = 0, refusal;
  const { target: _target, createAttemptId: _attempt, ...originalPlacement } = placement;
  const { kind: _kind, storageRef: _storage, expectedRevision: _revision, ...secondFacts } = facts;
  try {
   await createAndReserveWorkerStorageAttachment(coreDb, { ...secondFacts, agentSessionId: testEntityId('as', 'a5-collision-session'), runtimeTargetId: secondTargetId, deploymentId: 'a5-collision-deployment', threadId: secondThread, authorizeContributor: () => true }, {
    attemptId: secondAttempt.attemptId, target, read: admitted.value.owner.read,
    write: (input, authority) => { assert.equal(input.kind, 'create-and-reserve'); posts++; secondStorageRef = input.storageRef; return admitted.value.owner.writeStorageAttachment(input, authority); },
    placement: { ...originalPlacement, createOperationId: 'a5-collision-create', createPayloadDigest: 'sha256:' + 'd'.repeat(64), providerRequestUuid: '00000000-0000-4000-8000-000000000002', projection: { ...placement.projection, sandboxBindingRef: 'a5-collision-binding', sandboxIntegrationBindingRef: 'a5-collision-integration' } },
    authorizeContributor: () => true, isCurrentAttempt: () => requireSchedulerExecutionAttempt(coreDb, secondAttempt.attemptId).phase === 'open',
   });
  } catch (error) { refusal = error.code ?? 'unavailable'; }
  await shutdownControlStoreWorkerClient();
  const reader = new Database(path, { readonly: true, fileMustExist: true });
  const heldCount = reader.prepare('SELECT count(*) AS count FROM sandbox_runtime_records WHERE release_proof_ref IS NULL').get().count;
  const original = getWorkerStoragePlacement({ sqlite: reader }, { createAttemptId: attempt.attemptId });
  const secondClaimCount = reader.prepare('SELECT count(*) AS count FROM sandbox_runtime_records WHERE create_attempt_id = ?').get(secondAttempt.attemptId).count;
  const secondBinding = getWorkerStorageBinding({ sqlite: reader }, { storageRef: secondStorageRef });
  const held = heldCount === 1 ? listHeldWorkerStoragePlacements({ sqlite: reader }, original) : null;
  reader.close();
  emit({ stage: 'collision-reopened', original, held, heldCount, secondClaimCount, secondBinding, secondStorageRef, posts, refusal, contender: Buffer.from(collisionProbe, 51, 41).toString('ascii'), secondEpoch });
 } else if (command.kind === 'observe') {
  emit({ stage: 'observed', ...observe() });
 } else if (command.kind === 'close') {
  await shutdownControlStoreWorkerClient();
  coreDb.sqlite.close();
  emit({ stage: 'closed' });
  break;
 } else { throw new Error('Unowned fixture operation'); }
}
await shutdownControlStoreWorkerClient();
if (coreDb.sqlite.open) coreDb.sqlite.close();
"###;

/// Validates A4's complete admitted held record before borrowing its existing adapter projection.
fn native_claim_rows(snapshot: &Value) -> Vec<crate::openshell_address::IncarnationRow<'_>> {
    snapshot["held"]
        .as_array()
        .unwrap()
        .iter()
        .map(|claim| {
            crate::openshell_address::OriginalPlacement::from_record(claim)
                .expect("the admitted A4 reader must supply its complete original record")
                .incarnation_row(false)
        })
        .collect()
}

const BINDING: &str = "app-replacement-idle-sandbox";
const DEADLINE: Duration = Duration::from_secs(15);

/// Bound loopback ports reported by the shim fixture before its entry marker.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HarnessPorts {
    integration_port: u16,
    native_port: u16,
}

/// Owns the temporary Core data and NanoHost root.
struct FixtureRoot(PathBuf);

impl Drop for FixtureRoot {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Owns one native Core process and reads its bounded observations.
pub(crate) struct AppPeer {
    process: Child,
    lines: Lines<BufReader<ChildStdout>>,
    /// Bounds fixture preparation, not the product operation or renewal deadline.
    setup_timeout: Duration,
}

impl AppPeer {
    /// Starts the real admitted Native owner fixture without changing an A4 source path.
    fn start_native(core: &Path, root: &Path, collision: bool) -> Self {
        let script = root.join("native-provider-fixture.mts");
        std::fs::write(&script, NATIVE_PROVIDER_FIXTURE).unwrap();
        let data = root.join("data");
        std::fs::create_dir(&data).unwrap();
        let mut command = Command::new("node");
        command
            .arg("--import")
            .arg(core.join("node_modules/tsx/dist/loader.mjs"))
            .arg(script)
            .arg(core)
            .arg(data);
        if collision {
            command.arg("collision");
        }
        let mut process = command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(process.stdout.take().unwrap()).lines();
        Self {
            process,
            lines,
            setup_timeout: Duration::from_secs(90),
        }
    }

    /// Joins an actual Native commit/reopen observation before the next SDK effect.
    async fn native_request(&mut self, command: Value, stage: &str) -> Value {
        let mut bytes = serde_json::to_vec(&command).unwrap();
        bytes.push(b'\n');
        self.process
            .stdin
            .as_mut()
            .unwrap()
            .write_all(&bytes)
            .await
            .unwrap();
        let result = self.observation(stage).await;
        assert_eq!(result["stage"], stage);
        result
    }

    fn start(core: &Path, root: &Path, port: Option<u16>) -> Self {
        Self::start_argument(core, root, port.map(|port| port.to_string()))
    }

    /// Starts the Native listener without a resident Harness for the public pairing witness.
    pub(crate) fn start_pair(core: &Path, root: &Path) -> Self {
        let mut peer = Self::start_argument(core, root, Some("runtime-pair".to_owned()));
        peer.setup_timeout = Duration::from_secs(30);
        peer
    }

    /// Starts the same fixture with its selected listener mode.
    fn start_argument(core: &Path, root: &Path, argument: Option<String>) -> Self {
        let mut command = Command::new("node");
        command
            .arg("--import")
            .arg(core.join("node_modules/tsx/dist/loader.mjs"))
            .arg(core.join("src/test-support/nanohost-app-replacement-peer.ts"))
            .arg(root);
        if let Some(argument) = argument {
            command.arg(argument);
        }
        let mut process = command
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(process.stdout.take().unwrap()).lines();
        Self {
            process,
            lines,
            setup_timeout: DEADLINE,
        }
    }

    /// Sends a command over this fixture's private pipe.
    pub(crate) async fn command(&mut self, command: &str) {
        let stdin = self.process.stdin.as_mut().unwrap();
        stdin.write_all(command.as_bytes()).await.unwrap();
        stdin.write_all(b"\n").await.unwrap();
        stdin.flush().await.unwrap();
    }

    /// Joins the graceful shutdown of this fixture's own Core process.
    pub(crate) async fn stop(&mut self) {
        // SAFETY: signal only the child process owned by this fixture.
        assert_eq!(
            unsafe { libc::kill(self.process.id().unwrap() as libc::pid_t, libc::SIGTERM) },
            0
        );
        assert!(
            tokio::time::timeout(self.setup_timeout, self.process.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
    }

    /// Reads one bounded observation without logging the private pipe.
    pub(crate) async fn observation(&mut self, stage: &str) -> Value {
        let line = tokio::time::timeout(self.setup_timeout, self.lines.next_line())
            .await
            .unwrap_or_else(|_| panic!("App observation timed out at {stage}"))
            .unwrap()
            .unwrap_or_else(|| panic!("App exited before observation at {stage}"));
        serde_json::from_str(&line).unwrap_or_else(|_| panic!("invalid App observation at {stage}"))
    }
}

/// A4.8's real occupied contender grants no Rust provider capability or second SDK Create.
#[test]
fn a5_native_collision_reopen_keeps_second_create_from_the_sdk() {
    use crate::environment_provider::AbsenceProof;
    use crate::openshell_address::{AddressError, BoundAddress};
    use crate::openshell_client::tests::{incarnation_gateway_fixture, on_create_fixture_stack};

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let root = FixtureRoot(std::env::temp_dir().join(format!("openkit-a5-collision-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos())));
            std::fs::create_dir(&root.0).unwrap();
            let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
            let mut native = AppPeer::start_native(&core, &root.0, true);
            let initial = native.observation("reserved-reopened").await;
            assert_eq!(initial["stage"], "reserved-reopened");
            let original = &initial["original"];
            assert!(original["providerNativeId"].is_null());
            assert!(original["releaseProofRef"].is_null());
            let (sdk, receiver) = incarnation_gateway_fixture("incarnation-create-held", original).await;
            let mut client = crate::openshell_client::NanoHostOpenShellClient::new("fixture-original-route".into(), PathBuf::new());
            client.bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap()).unwrap();
            client.fixture_client(sdk);
            let mut rows = native_claim_rows(&initial);
            let bound = BoundAddress::from_rows(rows[0].scope, &mut rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
            assert_eq!(bound.name(), original["providerAddress"].as_str().unwrap());
            let mut create = Box::pin(client.create_incarnation(&bound, original["createOperationId"].as_str().unwrap(), openshell_sdk::SandboxSpec {
                image: Some(initial["template"]["imageDigest"].as_str().unwrap().into()), ..Default::default()
            }, openshell_sdk::raw::proto::SandboxPolicy::default(), &[], tokio::time::Instant::now() + Duration::from_secs(120), None));
            tokio::time::timeout(DEADLINE, async {
                loop {
                    tokio::select! {
                        _ = &mut create => panic!("the actual first Create reply must remain held"),
                        () = tokio::task::yield_now() => {}
                    }
                    if receiver.calls.lock().unwrap().iter().any(|(method, _)| method == "CreateSandbox") { break; }
                }
            }).await.expect("first SDK Create must be received before recording unknown");
            let unknown = native.native_request(serde_json::json!({"kind":"mark-unknown"}), "unknown-reopened").await;
            assert_eq!(unknown["binding"]["state"], "unknown");
            assert_eq!(unknown["original"], *original);
            assert!(client.inspect_incarnation(&bound).await.unwrap().is_none());
            let unknown_rows = native_claim_rows(&unknown);
            let inventory = client.inventory_incarnations(unknown_rows[0].scope, &unknown_rows, 1).await.unwrap();
            assert!(inventory.observed.is_empty());
            assert_eq!(inventory.absence, AbsenceProof::EpochRenewalOnly);
            let held_after_miss = native.native_request(serde_json::json!({"kind":"observe"}), "observed").await;
            assert_eq!(held_after_miss["original"], *original);
            assert_eq!(held_after_miss["binding"]["state"], "unknown");
            assert_eq!(held_after_miss["held"].as_array().unwrap().len(), 1);
            for cleanup_claimed in [false, true] {
                let release = native.native_request(serde_json::json!({"kind":"release-observed-miss", "cleanupProved":cleanup_claimed}), "release-reopened").await;
                assert_eq!(release["refusal"], "storage_fenced", "an SDK miss cannot qualify the original Native claim for release");
                assert_eq!(release["posts"], if cleanup_claimed { 1 } else { 0 }, "caller-side refusal cannot substitute for the actual admitted Native release entry");
                if cleanup_claimed { assert!(release["admissionChecks"].as_u64().unwrap() > 0, "the real admitted Native write must reach its pre-post authority check"); }
                assert_eq!(release["acknowledged"], 0, "no Native release may acknowledge");
                assert_eq!(release["binding"], held_after_miss["binding"], "an absent acknowledgement alone cannot prove no commit");
                assert_eq!(release["original"], *original);
                assert_eq!(release["held"], held_after_miss["held"]);
            }
            let conflict = native.native_request(serde_json::json!({"kind":"collide"}), "collision-reopened").await;
            assert_eq!(conflict["heldCount"], 1, "only the original reservation may be committed");
            assert_eq!(conflict["secondClaimCount"], 0);
            assert_eq!(conflict["refusal"], "occupied");
            assert_eq!(conflict["posts"], 1);
            assert!(conflict["secondBinding"].is_null());
            assert_ne!(conflict["secondStorageRef"], original["storageRef"]);
            assert_ne!(conflict["secondEpoch"], original["originHostEpochId"]);
            assert_ne!(conflict["contender"], original["sandboxRuntimeId"]);
            assert_eq!(conflict["original"], *original);
            let mut held = native_claim_rows(&conflict);
            let contender = conflict["contender"].as_str().unwrap();
            assert!(contender.starts_with("sbxi_") && contender.len() == 41);
            assert!(conflict["secondStorageRef"].as_str().unwrap().starts_with("wst_"));
            let mut scope = held[0].scope;
            scope.host_epoch = conflict["secondEpoch"].as_str().unwrap();
            assert!(matches!(BoundAddress::from_rows(scope, &mut held, contender), Err(AddressError::Conflict)), "the refused real contender must have no provider capability");
            let methods: Vec<_> = receiver.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
            assert_eq!(methods, ["CreateSandbox", "GetSandbox", "ListSandboxes"], "the SDK must receive only the original Create, not the conflicting contender");
            drop(create);
            native.native_request(serde_json::json!({"kind":"close"}), "closed").await;
            assert!(native.process.wait().await.unwrap().success());
            receiver.peer.abort();
            let _ = receiver.peer.await;
        });
    });
}

/// Matched SDK evidence binds through the public Native owner and survives a real reopen into paged inventory.
#[test]
fn a5_native_bound_projection_validates_paged_inventory_and_exact_inspection() {
    use crate::environment_provider::AbsenceProof;
    use crate::openshell_address::{AddressError, BoundAddress};
    use crate::openshell_client::tests::{incarnation_gateway_fixture, on_create_fixture_stack};

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let root = FixtureRoot(std::env::temp_dir().join(format!(
                        "openkit-a5-bound-{}-{}",
                        std::process::id(),
                        SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap()
                            .as_nanos()
                    )));
                std::fs::create_dir(&root.0).unwrap();
                let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
                let mut native = AppPeer::start_native(&core, &root.0, false);
                let initial = native.observation("reserved-reopened").await;
                let original = &initial["original"];
                assert!(original["providerNativeId"].is_null());
                let (sdk, receiver) =
                    incarnation_gateway_fixture("incarnation-owned", original).await;
                let mut client = crate::openshell_client::NanoHostOpenShellClient::new(
                    "fixture-original-route".into(),
                    PathBuf::new(),
                );
                client
                    .bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap())
                    .unwrap();
                client.fixture_client(sdk);
                let mut rows = native_claim_rows(&initial);
                let bound = BoundAddress::from_rows(
                    rows[0].scope,
                    &mut rows,
                    original["sandboxRuntimeId"].as_str().unwrap(),
                )
                .unwrap();
                assert_eq!(bound.name(), original["providerAddress"].as_str().unwrap());
                let created = client
                    .create_incarnation(
                        &bound,
                        original["createOperationId"].as_str().unwrap(),
                        openshell_sdk::SandboxSpec {
                            image: Some(
                                initial["template"]["imageDigest"].as_str().unwrap().into(),
                            ),
                            ..Default::default()
                        },
                        openshell_sdk::raw::proto::SandboxPolicy::default(),
                        &[],
                        tokio::time::Instant::now() + Duration::from_secs(120),
                        None,
                    )
                    .await
                    .unwrap();
                let retained = native
                    .native_request(
                        serde_json::json!({"kind":"bind-native", "nativeId":created.id}),
                        "bound-reopened",
                    )
                    .await;
                assert_eq!(retained["original"]["providerNativeId"], created.id);
                assert_eq!(
                    retained["original"]["sandboxRuntimeId"],
                    original["sandboxRuntimeId"]
                );
                assert_eq!(
                    retained["original"]["originHostEpochId"],
                    original["originHostEpochId"]
                );
                assert_eq!(
                    retained["original"]["writerGeneration"],
                    original["writerGeneration"]
                );
                assert!(retained["original"]["releaseProofRef"].is_null());
                let held = native_claim_rows(&retained);
                let inventory = client
                    .inventory_incarnations(held[0].scope, &held, 1)
                    .await
                    .unwrap();
                assert_eq!(inventory.absence, AbsenceProof::EpochRenewalOnly);
                assert_eq!(
                    inventory.observed.len(),
                    1,
                    "the original bound object must survive the empty first page"
                );
                assert_eq!(inventory.observed[0].id, created.id);
                assert_eq!(inventory.observed[0].name, created.name);
                assert_eq!(inventory.observed[0].workspace, created.workspace);
                let methods: Vec<_> = receiver
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(method, _)| method.clone())
                    .collect();
                assert_eq!(
                    methods,
                    [
                        "CreateSandbox",
                        "GetSandbox",
                        "ListSandboxes",
                        "ListSandboxes"
                    ]
                );
                let (foreign_sdk, foreign) = incarnation_gateway_fixture(
                    "incarnation-foreign-native",
                    &retained["original"],
                )
                .await;
                let mut foreign_client = crate::openshell_client::NanoHostOpenShellClient::new(
                    "fixture-original-route".into(),
                    PathBuf::new(),
                );
                foreign_client
                    .bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap())
                    .unwrap();
                foreign_client.fixture_client(foreign_sdk);
                assert!(matches!(
                    foreign_client
                        .inventory_incarnations(held[0].scope, &held, 1)
                        .await,
                    Err(AddressError::Conflict)
                ));
                let methods: Vec<_> = foreign
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(method, _)| method.clone())
                    .collect();
                assert_eq!(methods, ["ListSandboxes", "ListSandboxes"]);
                let (epoch_sdk, epoch_receiver) =
                    incarnation_gateway_fixture("incarnation-foreign-epoch", &retained["original"])
                        .await;
                let mut epoch_client = crate::openshell_client::NanoHostOpenShellClient::new(
                    "fixture-original-route".into(),
                    PathBuf::new(),
                );
                epoch_client
                    .bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap())
                    .unwrap();
                epoch_client.fixture_client(epoch_sdk);
                let mut bound_rows = native_claim_rows(&retained);
                let exact = BoundAddress::from_rows(
                    bound_rows[0].scope,
                    &mut bound_rows,
                    original["sandboxRuntimeId"].as_str().unwrap(),
                )
                .unwrap();
                assert!(matches!(
                    epoch_client.inspect_incarnation(&exact).await,
                    Err(AddressError::Conflict)
                ));
                let methods: Vec<_> = epoch_receiver
                    .calls
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(method, _)| method.clone())
                    .collect();
                assert_eq!(methods, ["GetSandbox"]);
                let unchanged = native
                    .native_request(serde_json::json!({"kind":"observe"}), "observed")
                    .await;
                assert_eq!(unchanged["original"], retained["original"]);
                assert_eq!(unchanged["held"], retained["held"]);
                native
                    .native_request(serde_json::json!({"kind":"close"}), "closed")
                    .await;
                assert!(native.process.wait().await.unwrap().success());
                for peer in [receiver.peer, foreign.peer, epoch_receiver.peer] {
                    peer.abort();
                    let _ = peer.await;
                }
            });
    });
}

/// Unknown Create redelivery reads the original object without a second mutation or payload change.
#[test]
fn a5_unknown_create_redelivery_inspects_original_and_binds_matched_evidence() {
    use crate::environment_provider::LifecycleEffectError;
    use crate::openshell_address::{AddressError, BoundAddress};
    use crate::openshell_client::tests::{
        GatewayObservation, incarnation_gateway_fixture, on_create_fixture_stack,
    };

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            let root = FixtureRoot(std::env::temp_dir().join(format!("openkit-a5-replay-{}-{}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos())));
            std::fs::create_dir(&root.0).unwrap();
            let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
            let mut native = AppPeer::start_native(&core, &root.0, false);
            let initial = native.observation("reserved-reopened").await;
            let original = &initial["original"];
            let (sdk, receiver) = incarnation_gateway_fixture("incarnation-create-held", original).await;
            let mut client = crate::openshell_client::NanoHostOpenShellClient::new("fixture-original-route".into(), PathBuf::new());
            client.bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap()).unwrap();
            client.fixture_client(sdk);
            let mut rows = native_claim_rows(&initial);
            let bound = BoundAddress::from_rows(rows[0].scope, &mut rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
            let spec = || openshell_sdk::SandboxSpec { image: Some(initial["template"]["imageDigest"].as_str().unwrap().into()), ..Default::default() };
            let policy = || openshell_sdk::raw::proto::SandboxPolicy::default();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
            let intent = original["createOperationId"].as_str().unwrap();
            let mut first = Box::pin(client.create_incarnation(&bound, intent, spec(), policy(), &[], deadline, None));
            tokio::time::timeout(DEADLINE, async {
                loop {
                    tokio::select! {
                        _ = &mut first => panic!("original Create reply must stay held"),
                        () = tokio::task::yield_now() => {}
                    }
                    if receiver.calls.lock().unwrap().iter().any(|(method, _)| method == "CreateSandbox") { break; }
                }
            }).await.expect("original Create must reach the SDK before redelivery");
            let unknown = native.native_request(serde_json::json!({"kind":"mark-unknown"}), "unknown-reopened").await;
            assert_eq!(unknown["original"], *original);
            drop(first);
            receiver.observe(GatewayObservation::Missing);
            let mut duplicate = Box::pin(client.create_incarnation(&bound, intent, spec(), policy(), &[], deadline, None));
            tokio::time::timeout(DEADLINE, async {
                loop {
                    tokio::select! {
                        result = &mut duplicate => { assert!(matches!(result, Err(LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_))))); break; },
                        () = tokio::task::yield_now() => {}
                    }
                    assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "CreateSandbox").count(), 1, "unknown redelivery must not send another Create");
                }
            }).await.expect("redelivery must inspect instead of waiting for the held original response");
            // Fault only the supplied projection; the canonical Native claim stays unchanged.
            let mut wrong_projection = native_claim_rows(&initial);
            wrong_projection[0].attachment_generation += 1;
            let wrong_bound = BoundAddress::from_rows(wrong_projection[0].scope, &mut wrong_projection, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
            let before_generation = receiver.calls.lock().unwrap().len();
            assert!(matches!(client.create_incarnation(&wrong_bound, intent, spec(), policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "redelivery must keep the original Native writer generation");
            assert_eq!(receiver.calls.lock().unwrap().len(), before_generation);
            let mut changed = spec();
            changed.image = Some("sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd".into());
            let before_changed = receiver.calls.lock().unwrap().len();
            assert!(matches!(client.create_incarnation(&bound, intent, changed, policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "a changed native payload must be a local conflict");
            assert_eq!(receiver.calls.lock().unwrap().len(), before_changed, "changed payload has no provider contact authority");
            receiver.observe(GatewayObservation::ForeignEpoch);
            assert!(matches!(client.create_incarnation(&bound, intent, spec(), policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))));
            let unbound = native.native_request(serde_json::json!({"kind":"observe"}), "observed").await;
            assert!(unbound["original"]["providerNativeId"].is_null());
            receiver.observe(GatewayObservation::Original);
            let recovered = client.create_incarnation(&bound, intent, spec(), policy(), &[], deadline, None).await.unwrap();
            let lost_binding = native.native_request(serde_json::json!({"kind":"bind-native-lost-result", "original":original, "nativeId":recovered.id}), "binding-result-lost-reopened").await;
            assert_eq!(lost_binding["original"]["providerNativeId"], recovered.id, "independent reopen must see the committed native ID despite the lost caller result");
            assert_eq!(lost_binding["acknowledged"], 1, "result loss must follow the actual Native acknowledgement");
            let retained = native.native_request(serde_json::json!({"kind":"probe-native-binding", "original":original, "nativeId":recovered.id}), "binding-probed").await;
            assert_eq!(retained["refusal"], serde_json::Value::Null, "the old unbound original snapshot may retry the same committed native ID");
            assert_eq!(retained["binding"], lost_binding["binding"]);
            assert_eq!(retained["original"], lost_binding["original"]);
            assert_eq!(retained["original"]["providerNativeId"], recovered.id);
            assert_eq!(retained["original"]["sandboxRuntimeId"], original["sandboxRuntimeId"]);
            assert_eq!(retained["original"]["writerGeneration"], original["writerGeneration"]);
            assert_eq!(retained["binding"]["state"], "unknown");
            let mut reopened_rows = native_claim_rows(&retained);
            assert_eq!(reopened_rows[0].native_id, Some(recovered.id.as_str()));
            let reopened = BoundAddress::from_rows(reopened_rows[0].scope, &mut reopened_rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
            assert!(tokio::time::Instant::now() < deadline, "fresh projection recovery must stay in the original window");
            assert_eq!(client.inspect_incarnation(&reopened).await.unwrap().unwrap().id, recovered.id, "same-row exact Get is the positive control");
            let before_reopened = receiver.calls.lock().unwrap().len();
            let replay = client.create_incarnation(&reopened, intent, spec(), policy(), &[], deadline, None).await.map(|sandbox| sandbox.id);
            assert_eq!(replay, Ok(recovered.id.clone()), "the newly bound Native projection must recover the identical request");
            assert_eq!(receiver.calls.lock().unwrap()[before_reopened..].iter().map(|(method, _)| method.as_str()).collect::<Vec<_>>(), ["GetSandbox"], "recognized bound redelivery must only Get the original address");
            let mut changed_reopened = spec();
            changed_reopened.image = Some("sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd".into());
            let before_changed_reopened = receiver.calls.lock().unwrap().len();
            assert!(matches!(client.create_incarnation(&reopened, "different-intent", spec(), policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "bound redelivery still checks the original operation");
            assert!(matches!(client.create_incarnation(&reopened, intent, changed_reopened, policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "bound redelivery still checks the original native payload");
            let mut wrong_reopened_rows = native_claim_rows(&retained);
            wrong_reopened_rows[0].attachment_generation += 1;
            let wrong_reopened = BoundAddress::from_rows(wrong_reopened_rows[0].scope, &mut wrong_reopened_rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
            assert!(matches!(client.create_incarnation(&wrong_reopened, intent, spec(), policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "bound redelivery still checks the original generation");
            assert_eq!(receiver.calls.lock().unwrap().len(), before_changed_reopened);
            let (fresh_sdk, fresh_receiver) = incarnation_gateway_fixture("incarnation-owned", &retained["original"]).await;
            let mut fresh_client = crate::openshell_client::NanoHostOpenShellClient::new("fixture-original-route".into(), PathBuf::new());
            fresh_client.bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap()).unwrap();
            fresh_client.fixture_client(fresh_sdk);
            assert!(matches!(fresh_client.create_incarnation(&reopened, intent, spec(), policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "a bound row cannot authorize a fresh mutation without an original admission");
            assert!(fresh_receiver.calls.lock().unwrap().is_empty());
            fresh_receiver.peer.abort(); let _ = fresh_receiver.peer.await;
            receiver.observe(GatewayObservation::ForeignNative);
            assert!(matches!(client.create_incarnation(&bound, intent, spec(), policy(), &[], deadline, None).await, Err(LifecycleEffectError::Epoch(EpochFault::IdentityMismatch))), "matched first native evidence cannot be replaced under an old unbound view");
            let stale_unbound = native_claim_rows(&initial);
            assert!(matches!(client.inventory_incarnations(stale_unbound[0].scope, &stale_unbound, 1).await, Err(AddressError::Conflict)), "inventory must also retain first matched native evidence");
            let unchanged = native.native_request(serde_json::json!({"kind":"observe"}), "observed").await;
            assert_eq!(unchanged["original"], retained["original"]);
            assert_eq!(unchanged["binding"]["state"], "unknown");
            let methods: Vec<_> = receiver.calls.lock().unwrap().iter().map(|(method, _)| method.clone()).collect();
            assert_eq!(methods, ["CreateSandbox", "GetSandbox", "GetSandbox", "GetSandbox", "GetSandbox", "GetSandbox", "GetSandbox", "ListSandboxes", "ListSandboxes"]);
            let mut faults = vec![("native ID", original.clone(), "foreign-native".to_owned())];
            for (field, value) in [
                ("createOperationId", "different-create"),
                ("createPayloadDigest", "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd"),
                ("createPrincipalRef", "different-principal"),
                ("createDeadline", "2026-11-21T01:00:00.000Z"),
                ("providerRequestUuid", "00000000-0000-4000-8000-000000000003"),
                ("providerGatewayRef", "changed-current-gateway"),
                ("providerWorkspace", "default"),
            ] {
                let mut faulted = original.clone();
                faulted[field] = value.into();
                faults.push((field, faulted, recovered.id.clone()));
            }
            for (field, faulted, native_id) in faults {
                let refused = native.native_request(serde_json::json!({"kind":"probe-native-binding", "original":faulted, "nativeId":native_id}), "binding-probed").await;
                assert_eq!(refused["refusal"], "storage_fenced", "{field} must not change under the original binding");
                assert_eq!(refused["acknowledged"], 0);
                assert_eq!(refused["original"], retained["original"]);
                assert_eq!(refused["binding"], retained["binding"]);
                assert_eq!(refused["held"], retained["held"]);
            }
            let final_binding = native.native_request(serde_json::json!({"kind":"bind-native", "nativeId":recovered.id}), "bound-reopened").await;
            assert_eq!(final_binding["original"], retained["original"]);
            assert_eq!(final_binding["binding"], retained["binding"]);
            assert_eq!(final_binding["held"], retained["held"]);
            native.native_request(serde_json::json!({"kind":"close"}), "closed").await;
            assert!(native.process.wait().await.unwrap().success());
            tokio::time::pause();
            tokio::time::advance(Duration::from_secs(121)).await;
            receiver.observe(GatewayObservation::Original);
            assert_eq!(client.inspect_incarnation(&bound).await.unwrap().unwrap().id, recovered.id, "the original SDK route must still be live after deadline expiry");
            let before_expired = receiver.calls.lock().unwrap().len();
            let mut expired = Box::pin(client.create_incarnation(&bound, intent, spec(), policy(), &[], tokio::time::Instant::now() + Duration::from_secs(120), None));
            let expired_result = loop {
                tokio::select! {
                    result = &mut expired => break result,
                    () = tokio::task::yield_now() => {}
                }
            };
            assert!(matches!(expired_result, Err(LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_)))), "redelivery cannot extend the original deadline");
            assert_eq!(receiver.calls.lock().unwrap().len(), before_expired, "an expired create has no provider contact authority");
            assert!(matches!(client.create_incarnation(&reopened, intent, spec(), policy(), &[], tokio::time::Instant::now() + Duration::from_secs(120), None).await, Err(LifecycleEffectError::Epoch(EpochFault::CreateOutcomeUncertain(_)))), "the bound projection cannot extend the original deadline either");
            assert_eq!(receiver.calls.lock().unwrap().len(), before_expired);
            tokio::time::resume();
            receiver.peer.abort(); let _ = receiver.peer.await;
        });
    });
}

/// Duplicate stops join the original Delete; neither an early miss nor caller loss permits another RPC.
#[test]
fn a5_delete_redelivery_joins_original_and_keeps_unknown_caller_loss_held() {
    use crate::environment_provider::Absent;
    use crate::openshell_address::{AddressError, BoundAddress};
    use crate::openshell_client::tests::{
        GatewayObservation, incarnation_gateway_fixture, on_create_fixture_stack,
    };

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            for lost_caller in [false, true] {
                let root = FixtureRoot(std::env::temp_dir().join(format!("openkit-a5-delete-{}-{}-{lost_caller}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos())));
                std::fs::create_dir(&root.0).unwrap();
                let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
                let mut native = AppPeer::start_native(&core, &root.0, false);
                let initial = native.observation("reserved-reopened").await;
                let original = &initial["original"];
                let (sdk, receiver) = incarnation_gateway_fixture("incarnation-delete-held", original).await;
                let mut client = crate::openshell_client::NanoHostOpenShellClient::new("fixture-original-route".into(), PathBuf::new());
                client.bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap()).unwrap();
                client.fixture_client(sdk);
                let observed = {
                    let mut rows = native_claim_rows(&initial);
                    let bound = BoundAddress::from_rows(rows[0].scope, &mut rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
                    client.create_incarnation(&bound, original["createOperationId"].as_str().unwrap(), openshell_sdk::SandboxSpec { image: Some(initial["template"]["imageDigest"].as_str().unwrap().into()), ..Default::default() }, openshell_sdk::raw::proto::SandboxPolicy::default(), &[], tokio::time::Instant::now() + Duration::from_secs(120), None).await.unwrap()
                };
                let retained = native.native_request(serde_json::json!({"kind":"bind-native", "nativeId":observed.id}), "bound-reopened").await;
                let mut rows = native_claim_rows(&retained);
                // Ingress closure is an explicit fixture premise, not proof of the pending A2/A6 fence.
                rows[0].stopped = true;
                let generation = rows[0].attachment_generation;
                let bound = BoundAddress::from_rows(rows[0].scope, &mut rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
                let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                let mut first = Box::pin(client.delete_incarnation(&bound, &observed.id, generation, deadline));
                tokio::time::timeout(DEADLINE, async {
                    loop {
                        tokio::select! {
                            _ = &mut first => panic!("original Delete response must stay held"),
                            () = tokio::task::yield_now() => {}
                        }
                        if receiver.calls.lock().unwrap().iter().any(|(method, _)| method == "DeleteSandbox") { break; }
                    }
                }).await.unwrap();
                let unknown = native.native_request(serde_json::json!({"kind":"mark-unknown"}), "unknown-reopened").await;
                assert_eq!(unknown["original"], retained["original"]);
                if lost_caller {
                    drop(first);
                    receiver.observe(GatewayObservation::Missing);
                    assert!(matches!(client.delete_incarnation(&bound, &observed.id, generation, deadline).await, Err(AddressError::Unknown)), "a lost original Delete cannot be replaced by a new call or a miss");
                } else {
                    let mut duplicate = Box::pin(client.delete_incarnation(&bound, &observed.id, generation, deadline));
                    // Drive redelivery against live external read barriers before releasing the first RPC.
                    for _ in 0..2 {
                        let mut probe = Box::pin(client.inspect_incarnation(&bound));
                        let ready = loop {
                            tokio::select! {
                                biased;
                                _ = &mut duplicate => panic!("duplicate Delete settled before the original RPC joined; SDK Delete count: {}", receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "DeleteSandbox").count()),
                                result = &mut probe => break result.unwrap().unwrap(),
                                () = tokio::task::yield_now() => {}
                            }
                        };
                        assert_eq!(ready.id, observed.id);
                        assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "DeleteSandbox").count(), 1, "only the original Delete may be in flight");
                    }
                    receiver.observe(GatewayObservation::Missing);
                    let mut missing = Box::pin(client.inspect_incarnation(&bound));
                    loop {
                        tokio::select! {
                            biased;
                            _ = &mut duplicate => panic!("an early Get miss cannot settle the original pending Delete"),
                            result = &mut missing => { assert!(result.unwrap().is_none()); break; },
                            () = tokio::task::yield_now() => {}
                        }
                    }
                    receiver.release_delete();
                    let mut first_result = None;
                    let duplicate_result = loop {
                        tokio::select! {
                            biased;
                            result = &mut duplicate => {
                                assert!(first_result.is_some(), "duplicate must join the original Delete result, not an independent miss");
                                break result;
                            },
                            result = &mut first, if first_result.is_none() => first_result = Some(result),
                            () = tokio::task::yield_now() => {}
                        }
                    };
                    assert_eq!(first_result.unwrap(), Ok(Absent::AwaitingPhysicalProof));
                    assert_eq!(duplicate_result, Ok(Absent::AwaitingPhysicalProof));
                    assert_eq!(client.delete_incarnation(&bound, &observed.id, generation, deadline).await, Ok(Absent::AwaitingPhysicalProof));
                }
                assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "DeleteSandbox").count(), 1, "redelivery or caller loss cannot send another Delete");
                let held = native.native_request(serde_json::json!({"kind":"observe"}), "observed").await;
                assert_eq!(held["original"], retained["original"]);
                assert_eq!(held["binding"]["state"], "unknown");
                assert_eq!(held["original"]["releaseProofRef"], serde_json::Value::Null);
                native.native_request(serde_json::json!({"kind":"close"}), "closed").await;
                assert!(native.process.wait().await.unwrap().success());
                tokio::time::pause();
                tokio::time::advance(Duration::from_secs(121)).await;
                assert!(client.inspect_incarnation(&bound).await.unwrap().is_none(), "the original SDK route must remain live for the expiry control");
                let before_expired = receiver.calls.lock().unwrap().len();
                assert!(matches!(client.delete_incarnation(&bound, &observed.id, generation, tokio::time::Instant::now() + Duration::from_secs(120)).await, Err(AddressError::Unknown)), "Delete redelivery cannot extend the original deadline or reuse an expired result");
                assert_eq!(receiver.calls.lock().unwrap().len(), before_expired);
                tokio::time::resume();
                receiver.peer.abort(); let _ = receiver.peer.await;
            }
        });
    });
}

/// Ready I/O or a parked joiner cannot publish an original Delete result after its first deadline.
#[test]
fn a5_delete_result_deadline_guards_original_and_parked_waiter() {
    use crate::environment_provider::Absent;
    use crate::openshell_address::{AddressError, BoundAddress};
    use crate::openshell_client::tests::{incarnation_gateway_fixture, on_create_fixture_stack};
    use std::future::{Future, poll_fn};
    use std::task::Poll;

    on_create_fixture_stack(|| {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            for scenario in ["in-time", "late-original", "late-waiter"] {
                let root = FixtureRoot(std::env::temp_dir().join(format!("openkit-a5-delete-deadline-{}-{}-{scenario}", std::process::id(), SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos())));
                std::fs::create_dir(&root.0).unwrap();
                let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
                let mut native = AppPeer::start_native(&core, &root.0, false);
                let initial = native.observation("reserved-reopened").await;
                let original = &initial["original"];
                let (sdk, receiver) = incarnation_gateway_fixture("incarnation-delete-held", original).await;
                let mut client = crate::openshell_client::NanoHostOpenShellClient::new("fixture-original-route".into(), PathBuf::new());
                client.bind_provider_gateway(original["providerGatewayRef"].as_str().unwrap()).unwrap();
                client.fixture_client(sdk);
                let observed = {
                    let mut rows = native_claim_rows(&initial);
                    let bound = BoundAddress::from_rows(rows[0].scope, &mut rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
                    client.create_incarnation(&bound, original["createOperationId"].as_str().unwrap(), openshell_sdk::SandboxSpec { image: Some(initial["template"]["imageDigest"].as_str().unwrap().into()), ..Default::default() }, openshell_sdk::raw::proto::SandboxPolicy::default(), &[], tokio::time::Instant::now() + Duration::from_secs(120), None).await.unwrap()
                };
                let retained = native.native_request(serde_json::json!({"kind":"bind-native", "nativeId":observed.id}), "bound-reopened").await;
                let mut rows = native_claim_rows(&retained);
                // The test covers SDK result deadlines, not the still-unpaired product ingress fence.
                rows[0].stopped = true;
                let generation = rows[0].attachment_generation;
                let bound = BoundAddress::from_rows(rows[0].scope, &mut rows, original["sandboxRuntimeId"].as_str().unwrap()).unwrap();
                let deadline = tokio::time::Instant::now() + Duration::from_secs(120);
                receiver.hold_readback();
                let mut first = Box::pin(client.delete_incarnation(&bound, &observed.id, generation, deadline));
                tokio::time::timeout(DEADLINE, async {
                    loop {
                        tokio::select! {
                            _ = &mut first => panic!("original Delete reply must be held"),
                            () = tokio::task::yield_now() => {}
                        }
                        if receiver.calls.lock().unwrap().iter().any(|(method, _)| method == "DeleteSandbox") { break; }
                    }
                }).await.unwrap();
                let unknown = native.native_request(serde_json::json!({"kind":"mark-unknown"}), "unknown-reopened").await;
                assert_eq!(unknown["original"], retained["original"]);
                assert_eq!(unknown["binding"]["state"], "unknown");
                let mut duplicate = Box::pin(client.delete_incarnation(&bound, &observed.id, generation, deadline));
                poll_fn(|context| {
                    assert!(duplicate.as_mut().poll(context).is_pending(), "joiner must park before the original result exists");
                    Poll::Ready(())
                }).await;
                receiver.release_delete();
                tokio::time::timeout(DEADLINE, async {
                    loop {
                        tokio::select! {
                            _ = &mut first => panic!("final exact Get reply must be held"),
                            () = tokio::task::yield_now() => {}
                        }
                        if receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "GetSandbox").count() == 3 { break; }
                    }
                }).await.unwrap();
                native.native_request(serde_json::json!({"kind":"close"}), "closed").await;
                assert!(native.process.wait().await.unwrap().success());
                assert!(tokio::time::Instant::now() < deadline, "fixture preparation must finish within the original window");
                tokio::time::pause();
                tokio::time::advance(Duration::from_secs(if scenario == "late-original" { 121 } else { 1 })).await;
                if scenario != "late-original" { assert!(tokio::time::Instant::now() < deadline); }
                receiver.release_readback();
                assert!(client.inspect_incarnation(&bound).await.unwrap().is_none(), "the same SDK route must remain live after releasing the final Get");
                let mut first_result = None;
                if scenario == "late-waiter" {
                    first_result = Some(loop {
                        tokio::select! {
                            result = &mut first => break result,
                            () = tokio::task::yield_now() => {}
                        }
                    });
                    assert_eq!(first_result, Some(Ok(Absent::AwaitingPhysicalProof)), "original result must be published in time for the parked-waiter arm");
                    tokio::time::advance(Duration::from_secs(121)).await;
                }
                let mut duplicate_result = None;
                while first_result.is_none() || duplicate_result.is_none() {
                    tokio::select! {
                        result = &mut first, if first_result.is_none() => first_result = Some(result),
                        result = &mut duplicate, if duplicate_result.is_none() => duplicate_result = Some(result),
                        () = tokio::task::yield_now() => {}
                    }
                }
                let expected_first = if scenario == "late-original" { Err(AddressError::Unknown) } else { Ok(Absent::AwaitingPhysicalProof) };
                let expected_duplicate = if scenario == "in-time" { Ok(Absent::AwaitingPhysicalProof) } else { Err(AddressError::Unknown) };
                assert_eq!(first_result.unwrap(), expected_first, "{scenario}: original publication must obey its first deadline");
                assert_eq!(duplicate_result.unwrap(), expected_duplicate, "{scenario}: parked waiter must obey its first deadline");
                assert_eq!(receiver.calls.lock().unwrap().iter().filter(|(method, _)| method == "DeleteSandbox").count(), 1);
                tokio::time::resume();
                receiver.peer.abort(); let _ = receiver.peer.await;
            }
        });
    });
}

/// Keeps one NanoHost loop, Epoch, and real idle Worker shim across a SIGTERM and fresh Core process.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn idle_harness_poll_during_app_shutdown_preserves_nanohost_epoch() {
    let root = FixtureRoot(std::env::temp_dir().join(format!(
        "openkit-app-replacement-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
    )));
    std::fs::create_dir(&root.0).unwrap();
    let host_root = root.0.join("host");
    std::fs::create_dir(&host_root).unwrap();
    let core = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../nanocore");
    let mut old_app = AppPeer::start(&core, &root.0, None);
    let address = old_app.observation("old listener").await;
    let port = address["port"].as_u64().unwrap() as u16;
    let url = format!("http://127.0.0.1:{port}");
    let slot_paths = SlotPairPaths {
        slot_a_secret: host_root.join("token-a"),
        slot_a_companion: host_root.join("token-a-meta"),
        slot_b_secret: host_root.join("token-b"),
        slot_b_companion: host_root.join("token-b-meta"),
    };
    let selection_context = CredentialSelectionContext {
        identity_id: "host_00000000-0000-7001-8000-000000000001".into(),
        deployment_id: address["deploymentId"].as_str().unwrap().to_owned(),
    };
    write_credential_slot(
        &slot_paths,
        CredentialSlot::A,
        &SlotWriteMaterial {
            token_id: "app-replacement-fixture".into(),
            issuance_generation: 1,
            identity_id: selection_context.identity_id.clone(),
            deployment_id: selection_context.deployment_id.clone(),
            secret: address["secret"].as_str().unwrap().to_owned(),
        },
    )
    .unwrap();
    let inputs = crate::NanoHostSessionInputs {
        rebuild_marker: host_root.join("fence-started"),
        transport: prepare_verified_session_transport(&url, &TlsTrustMaterial::Platform).unwrap(),
        rendezvous_url: url,
        slot_paths,
        selection_context,
    };
    let (mut coordinator, _) = EpochCoordinator::collection_fixture(&host_root);
    let _gateway = crate::tests::bind_session_fixture_provider(&mut coordinator).await;
    let reports = coordinator.fixture_invalidation_reports(&host_root);
    let physical_epoch = coordinator.physical_epoch().to_string();
    let projection = coordinator.outer_route_projection();
    let mut shim = Command::new("node")
        .arg("--import")
        .arg(core.join("node_modules/tsx/dist/loader.mjs"))
        .arg(core.join(
            "../../packages/worker-shim/src/test-support/nanohost-app-replacement-harness.ts",
        ))
        .kill_on_drop(true)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut shim_output = BufReader::new(shim.stdout.take().unwrap()).lines();
    let ports: HarnessPorts = tokio::time::timeout(DEADLINE, async {
        let ports = shim_output
            .next_line()
            .await
            .unwrap()
            .expect("shim loopback ports");
        let marker = shim_output.next_line().await.unwrap();
        assert_eq!(marker.as_deref(), Some("OPENKIT_WORKER_SHIM_ENTRY_V1"));
        serde_json::from_str(&ports).expect("valid shim loopback ports")
    })
    .await
    .expect("shim startup observations within the fixture deadline");
    assert_ne!(ports.integration_port, 0);
    assert_ne!(ports.native_port, 0);
    assert_ne!(ports.integration_port, ports.native_port);
    eprintln!(
        "Harness fixture loopback ports: integration={} native={}",
        ports.integration_port, ports.native_port
    );
    let shim_socket = TcpStream::connect(("127.0.0.1", ports.integration_port))
        .await
        .unwrap();
    // Supply the fixture's stock-forward byte boundary over loopback. The same
    // production route projection carries requests and resets across Core generations.
    let route = tokio::spawn(async move {
        let mut connection = h2::server::handshake(shim_socket).await?;
        while let Some(incoming) = connection.accept().await {
            let (request, respond) = incoming?;
            let projection = projection.clone();
            tokio::spawn(async move {
                projection
                    .forward(
                        crate::sandbox_bridge::RouteFamily::WorkerControl,
                        request,
                        respond,
                        BINDING,
                        "sandbox-binding",
                    )
                    .await
            });
        }
        Ok(())
    });
    let bridge =
        OpenSandboxBridge::new(route, "fixture-authorization".into(), BINDING.into(), true);
    let response = tokio::spawn(async move {
        let status = shim
            .wait()
            .await
            .map_err(|_| EpochFault::MemberExited(None))?;
        let exit_status = status.code().ok_or(EpochFault::MemberExited(None))?;
        Ok(WorkerBootstrapCompletion {
            monitor_exit: true,
            clean_response: true,
            exit_status,
        })
    });
    let response_abort = response.abort_handle();
    let bootstrap = WorkerBootstrapMonitor::from_test_task(response, bridge.task_handle());
    coordinator
        .fixture_accept_harness_bridge(bridge, bootstrap)
        .unwrap();
    assert!(
        coordinator.has_live_bridge(),
        "fixture must retain the live Harness bridge before shutdown"
    );

    let host = crate::run_sessions(
        inputs,
        coordinator,
        None,
        tokio::time::Instant::now() + crate::STARTUP_READINESS_HARD_LIMIT,
    );
    let replacement = async {
        let first = old_app.observation("idle Harness poll").await;
        assert_eq!(first["epoch"], physical_epoch);
        assert_eq!(first["generation"], 1);
        let host_pid = std::process::id();
        assert_eq!(
            old_app.observation("poll in flight").await["poll"],
            "in-flight"
        );
        let old_pid = old_app.process.id().unwrap();
        // This is the same signal delivered by an ordinary Docker stop.
        assert_eq!(
            unsafe { libc::kill(old_pid as libc::pid_t, libc::SIGTERM) },
            0
        );
        let shutdown = old_app.observation("poll during shutdown").await;
        assert_eq!(shutdown["poll"], "during-shutdown");
        // Keep the writer alive long enough for a delivered terminal response to reach the
        // supervised member. On transport loss the same loop survives the actual listener outage.
        tokio::time::sleep(Duration::from_millis(500)).await;
        old_app
            .process
            .stdin
            .take()
            .unwrap()
            .write_all(b"publish-close\n")
            .await
            .unwrap();
        let stopped = old_app.observation("durable predecessor close").await;
        assert_eq!(stopped["stopped"], true);
        assert_eq!(stopped["ready"], false);
        assert_eq!(stopped["generation"], first["generation"]);
        assert!(
            tokio::time::timeout(DEADLINE, old_app.process.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
        assert_eq!(shutdown["streamDestroyed"], true);

        let mut new_app = AppPeer::start(&core, &root.0, Some(port));
        assert_eq!(
            new_app.observation("replacement listener").await["port"],
            port
        );
        assert_ne!(new_app.process.id().unwrap(), old_pid);
        let successor = new_app.observation("successor idle Harness poll").await;
        assert_eq!(successor["epoch"], physical_epoch);
        assert_eq!(
            successor["generation"],
            first["generation"].as_u64().unwrap() + 1
        );
        assert_eq!(successor["predecessorFenced"], true);
        assert_eq!(std::process::id(), host_pid);
        assert!(!response_abort.is_finished());
        eprintln!(
            "NanoHost PID {host_pid} and Epoch {physical_epoch} survived generations {} -> {} with predecessor fencing",
            first["generation"], successor["generation"]
        );
        new_app
    };
    tokio::pin!(host);
    tokio::select! {
        biased;
        failure = &mut host => panic!("NanoHost ended during App replacement: {}", failure.unwrap_err()),
        _successor = replacement => {}
    }
    assert_eq!(std::fs::read_dir(reports).unwrap().count(), 0);
    response_abort.abort();
}
