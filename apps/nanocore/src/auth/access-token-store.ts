import type {
  ControlAccessTokenIssuerRef,
  ControlAccessTokenPrincipalRef,
  ControlAccessTokenRunSubject,
  OpenKitAccessTokenScope,
  OpenKitAccessTokenStatus,
} from './access-token.js';

/** Input for creating one durable OpenKit access-token record. */
export interface CreateOpenKitAccessTokenRecordInput {
  /** User id that owns the token. */
  ownerUserId: string;
  /** Actual issuance principal when the owning producer has proved it; never inferred from owner. */
  issuerRef?: ControlAccessTokenIssuerRef | null;
  /** Existing-record native client selection, never a public caller field. */
  principalRef?: ControlAccessTokenPrincipalRef | null;
  /** Token scope. */
  scope: OpenKitAccessTokenScope;
  /** Workspace ids bound to workspace-scoped tokens. */
  workspaceIds: readonly string[];
  /** Expiration timestamp. */
  expiresAt: string;
  /** Current time. */
  now?: Date;
  /** Optional deterministic token id for tests. */
  tokenId?: string;
  /** Optional deterministic token secret for tests. */
  secret?: string;
  /** Previous token id when this token replaces an older token. */
  predecessorTokenId?: string | null;
}

/** Newly issued OpenKit access token. */
export interface OpenKitAccessTokenIssueResult {
  /** Durable token id. */
  tokenId: string;
  /** Plaintext token secret returned exactly once by the caller. */
  secret: string;
  /** Redacted durable record created for the token. */
  record: OpenKitAccessTokenRecord;
}

/** Input for rotating one durable OpenKit access-token record. */
export interface RotateOpenKitAccessTokenRecordInput {
  /** Grace window in seconds for the predecessor token. */
  graceSeconds: number;
  /** Current time. */
  now?: Date;
}

/** Hash-only successor material prepared outside the native deciding section. */
export interface PreparedOpenKitAccessTokenRotationInput
  extends RotateOpenKitAccessTokenRecordInput {
  readonly successor: {
    readonly tokenId: string;
    readonly tokenHash: string;
  };
}

/** Original mutation-time snapshots, without a plaintext credential. */
export type PreparedOpenKitAccessTokenRotationResult = Omit<
  OpenKitAccessTokenRotationResult,
  'secret'
>;

/** Newly issued token plus the rotated predecessor record. */
export interface OpenKitAccessTokenRotationResult extends OpenKitAccessTokenIssueResult {
  /** Redacted predecessor record after rotation. */
  rotatedRecord: OpenKitAccessTokenRecord;
}

/** Private redacted durable OpenKit access-token record; public projections omit issuerRef. */
export interface OpenKitAccessTokenRecord {
  /** Durable token id. */
  tokenId: string;
  /** User id that owns the token. */
  ownerUserId: string;
  /** Actual issuance principal, or no verified lineage for a legacy/unsupported link. */
  issuerRef: ControlAccessTokenIssuerRef | null;
  /** Actual native Integration selection; only NULL means an ordinary User token. */
  principalRef: ControlAccessTokenPrincipalRef | null;
  /** Native run subject, never a useful Human or Integration credential. */
  runSubject: ControlAccessTokenRunSubject | null;
  /** Token scope. */
  scope: OpenKitAccessTokenScope;
  /** Workspace ids bound to workspace-scoped tokens. */
  workspaceIds: string[];
  /** Token lifecycle status. */
  status: OpenKitAccessTokenStatus;
  /** Issue timestamp. */
  issuedAt: string;
  /** Expiration timestamp. */
  expiresAt: string;
  /** Revocation timestamp. */
  revokedAt: string | null;
  /** Previous token id for rotated tokens. */
  predecessorTokenId: string | null;
  /** Rotation grace expiry. */
  rotatedGraceExpiresAt: string | null;
  /** Last successful use timestamp. */
  lastUsedAt: string | null;
  /** Last successful use channel. */
  lastUsedChannel: string | null;
  /** Last successful use source summary. */
  lastUsedSource: string | null;
}

/** Verified durable OpenKit access-token record. */
export type VerifiedOpenKitAccessTokenRecord = OpenKitAccessTokenRecord;

/** Exact existing hash-only insertion tuple, shared by issuance and native stopped recovery. */
export interface InsertOpenKitAccessTokenRecordInput {
  readonly tokenId: string;
  readonly tokenHash: string;
  readonly ownerUserId: string;
  readonly scope: OpenKitAccessTokenScope;
  readonly workspaceIds: readonly string[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly predecessorTokenId?: string | null;
  readonly issuerRef?: ControlAccessTokenIssuerRef | null;
  readonly principalRef?: ControlAccessTokenPrincipalRef | null;
  readonly runSubject?: ControlAccessTokenRunSubject;
}

/** Current non-secret deployment-administrator authority proved from durable Token state. */
export interface CurrentDeploymentAdminAuthority {
  /** Token id that currently grants server administration, absent only in local mode. */
  readonly tokenId: string | null;
  /** Canonical user that owns the authority. */
  readonly userId: string;
}

/** Raised when an operation has no current usable deployment-administrator authority. */
export class DeploymentAdminRequiredError extends Error {
  public constructor() {
    super('Current deployment administrator authority is required.');
    this.name = 'DeploymentAdminRequiredError';
  }
}

export { accessTokenActor } from './audit-attribution.js';

/** Reports whether a caller-supplied access-token expiry is strictly after the server clock. */
export function isAccessTokenExpiryStrictlyFuture(expiresAt: string, now: Date): boolean {
  const expiresMs = Date.parse(expiresAt);
  return Number.isFinite(expiresMs) && expiresMs > now.getTime();
}
