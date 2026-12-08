// What SMTP submission does around `prepareSubmission`, wherever the message comes from: who may
// send as an Account, what a message buffers, and the one `submit` of a prepared message with its
// retry, its discard and its blob repair.
/* oxlint-disable max-classes-per-file -- the two errors an op call ends with */
import type { AppPasswordScope } from "@cubby/directory";

import { blobAccess } from "../account/blobs";
import type { VerifiedCaller } from "../contracts";
import { SMTP_CONTRACT } from "./ops";
import type { SmtpOp, SmtpParameters, SmtpRefusal, SmtpResult } from "./ops";
import type { Prepared } from "./prepare";

/** What a message reserves before its first chunk when its size was not declared. */
export const FIRST_RESERVATION = 1024 * 1024;
/**
 * The bytes a message holds while it is assembled: its chunks, the joined copy and the assembled
 * copy (ADR 0036 counts it twice; `prepareSubmission` joins first).
 */
export const ASSEMBLY_COPIES = 3;

/** The Directory or the Account did not answer: SMTP answers `451 4.3.0`. */
export class UnansweredError extends Error {
  override readonly name = "UnansweredError";
}

/** An Account of another deploy answered `stale`. */
export class StaleError extends Error {
  override readonly name = "StaleError";
}

/**
 * An app password that sends as no Account whatever the address: read only (ADR 0056), or
 * restricted without mail:send (ADR 0065). Refused before any address is resolved.
 */
export const sendsNothing = (scope: AppPasswordScope | undefined): boolean =>
  scope?.readOnly === true || scope?.allow?.includes("mail:send") === false;

/**
 * Only a member or admin sends as an Account (ADR 0001): a Grant of either role, its owner's
 * implicit one included, so never a read-only app password (ADR 0056).
 */
export const maySend = (caller: VerifiedCaller, accountId: string): boolean =>
  caller.roles[accountId] === "member" || caller.roles[accountId] === "admin";

/** The envelope a `submit` carries beside the prepared message. */
export interface SubmitEnvelope {
  /** MAIL FROM as written; null for `<>`. */
  from: string | null;
  parameters: SmtpParameters;
  rcpts: { email: string; parameters: SmtpParameters }[];
}

/**
 * One `submit`, sent again once with the same key when it fails without an answer; after the
 * second, the MIME is discarded and the error rethrown, so the client retries. `repairBlob` puts
 * the bytes again first. `call` throws `UnansweredError` for a call that failed.
 */
export const submitPrepared = async (
  call: (op: SmtpOp) => Promise<SmtpResult>,
  bucket: R2Bucket,
  envelope: SubmitEnvelope,
  prepared: Prepared
): Promise<{ submissionId: string } | SmtpRefusal> => {
  const { accountId, mimeHash, size } = prepared;
  const op: SmtpOp = {
    contract: SMTP_CONTRACT,
    envelopeFrom: prepared.envelopeFrom,
    identityId: prepared.identityId,
    mailFrom: envelope.from,
    mailParameters: envelope.parameters,
    messageId: prepared.messageId,
    mimeHash,
    op: "submit",
    rcptTo: envelope.rcpts,
    size,
    submitKey: prepared.submitKey,
  };
  let result: SmtpResult;
  try {
    result = await call(op).catch((error: unknown) => {
      if (error instanceof UnansweredError) {
        return call(op);
      }
      throw error;
    });
  } catch (error) {
    if (error instanceof UnansweredError) {
      await call({
        contract: SMTP_CONTRACT,
        mimeHash,
        op: "discard",
        size,
      }).catch(() => {
        // Unreachable: the object stays in R2 unreferenced, which the blob reconcile reports.
      });
    }
    throw error;
  }
  if ("refused" in result) {
    return result;
  }
  const committed = result as { submissionId: string; repairBlob?: true };
  if (committed.repairBlob) {
    try {
      await blobAccess(bucket, accountId, Date.now).storeMessage(prepared.mime);
    } catch {
      // The client's retry is answered by the submitKey, with repairBlob again.
      throw new UnansweredError();
    }
  }
  return { submissionId: committed.submissionId };
};
