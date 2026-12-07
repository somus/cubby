// The reasons the Directory gives with a Conflict (409).
// The Conflict class itself lives in @cubby/result.
export { Conflict } from "@cubby/result";

/** Why a write conflicts with existing state. */
export type ConflictReason =
  | "duplicateAddress"
  | "lastAddress"
  | "duplicateDomain"
  | "duplicateExternalIdentity"
  | "domainInUse"
  | "grantCap"
  | "ownerGrant"
  | "accountDisabled"
  | "accountNotDeleted"
  | "personalAccount"
  | "domainNotRouted"
  | "workerVersionSchema"
  | "accountErasing"
  | "idempotencyMismatch"
  | "staleGeneration"
  | "accountPlaced";
