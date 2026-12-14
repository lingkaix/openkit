// Compile with NanoCore's normal typecheck. These negative witnesses use only
// public types and emit no calls. Reintroducing a control surface fails TS2578.
import type { getControlStoreWorkerClient } from '../storage/control-store-worker-client.js';

type Client = ReturnType<typeof getControlStoreWorkerClient>;
type Options = NonNullable<Parameters<Client['coreJournalClassified']>[2]>;
type Pause = NonNullable<Parameters<Client['pauseForDataRootBackup']>[1]>;
type Checkpoint = NonNullable<Parameters<Client['checkpoint']>[1]>;
type Capture = NonNullable<Parameters<Client['tryPauseForWorkspaceCapture']>[2]>;

// @ts-expect-error A1, DA04, RA12 cannot submit a frozen command from a retired opening or writer.
export type PriorCommand = Client['submitWrite'];
// @ts-expect-error A1 cannot attach an old opening generation to a new journal write.
export type OldOpening = Options['openingGeneration'];
// @ts-expect-error DA04 cannot select a worker incarnation from before a crash.
export type PriorHost = Options['hostIncarnation'];
// @ts-expect-error A3, A4, A9, D7, D9, DA05, RA05, RA23, RA24 and C1 cannot submit a hand-built barrier.
export type RawBarrier = Client['submitBarrier'];
// @ts-expect-error DA05 cannot target an earlier generation for checkpoint.
export type OldCheckpoint = Checkpoint['openingGeneration'];
// @ts-expect-error A3 cannot choose a stale generation to release a pause.
export type OldPause = Pause['openingGeneration'];
// @ts-expect-error D9, C1, RA24 cannot mutate or forge the owner's pause token.
export type PauseId = Pause['pauseTokenId'];
// @ts-expect-error A9, D7 cannot smuggle an authorized open into a capture.
export type CaptureOpen = Capture['openInput'];
// @ts-expect-error C1 cannot supply a stale capture generation.
export type StaleCut = Capture['captureGeneration'];
// @ts-expect-error A4 cannot inject a publication barrier and its cell.
export type PolicyCell = Parameters<Client['runtimePolicyPublication']>[1]['decisionCell'];
// @ts-expect-error C1 callers cannot install an arbitrary cell on a live connection.
export type RegisterCell = Client['registerConnectionCommand'];
// @ts-expect-error C1 and RA03 cannot allocate an attempt identifier.
export type AllocateId = Client['allocateCommandId'];
// @ts-expect-error RA03, A2 and DA08 cannot supply a duplicate command identifier.
export type CommandId = Options['commandId'];
// @ts-expect-error RA13 cannot add a second plan to a revoked operation.
export type ExtraPlan = Options['stagePlan'];
// @ts-expect-error RA13 cannot replace the original journal cell.
export type ExtraCell = Options['decisionCell'];
// @ts-expect-error RA18 and RA26 cannot supply checkpoint permits or nested accessors.
export type OuterPermit = Checkpoint['stagePermit'];
// @ts-expect-error DA06 cannot replace a revoked close decision.
export type CloseCell = NonNullable<Parameters<Client['close']>[3]>['decisionCell'];
// @ts-expect-error DA17 cannot migrate a fresh store under a caller-supplied decision.
export type OpenCell = NonNullable<Parameters<Client['open']>[2]>['decisionCell'];
