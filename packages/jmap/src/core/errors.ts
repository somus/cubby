// Wire shapes of JMAP errors (RFC 8620 §3.6) and conversions from the tagged store errors.

/** Every method-level error and SetError type the server answers (RFC 8620, RFC 8621, RFC 9661, Cubby). */
type JmapErrorType =
  // RFC 8620 §3.6.2 method-level errors
  | "serverUnavailable"
  | "serverFail"
  | "unknownMethod"
  | "invalidArguments"
  | "invalidResultReference"
  | "forbidden"
  | "accountNotFound"
  | "accountNotSupportedByMethod"
  | "accountReadOnly"
  | "requestTooLarge"
  | "cannotCalculateChanges"
  | "stateMismatch"
  | "anchorNotFound"
  | "unsupportedSort"
  | "unsupportedFilter"
  | "tooManyChanges"
  | "fromAccountNotFound"
  // RFC 9404 §4.3 method-level error
  | "unknownDataType"
  // RFC 8620 §5.3 SetErrors
  | "overQuota"
  | "tooLarge"
  | "rateLimit"
  | "notFound"
  | "invalidPatch"
  | "willDestroy"
  | "invalidProperties"
  | "singleton"
  | "alreadyExists"
  // RFC 8621 SetErrors
  | "mailboxHasChild"
  | "mailboxHasEmail"
  | "blobNotFound"
  | "invalidEmail"
  | "tooManyRecipients"
  | "noRecipients"
  | "invalidRecipients"
  | "forbiddenMailFrom"
  | "forbiddenFrom"
  | "forbiddenToSend"
  | "cannotUnsend"
  // RFC 9007 SetError
  | "mdnAlreadySent"
  // RFC 9610 SetError
  | "addressBookHasContents"
  // JMAP Calendars (draft-ietf-jmap-calendars-33 §10.8) SetErrors and method-level errors
  | "calendarHasEvent"
  | "noSupportedScheduleMethods"
  | "expandDurationTooLarge"
  | "cannotCalculateOccurrences"
  // RFC 9661 SetErrors
  | "invalidSieve"
  | "sieveIsActive"
  // Cubby: Import/set refuses a provider it cannot sign in to
  | "unsupportedProvider";

/** A method-level error or SetError as it appears on the wire. */
export interface JmapError {
  type: JmapErrorType;
  description?: string;
  properties?: string[];
  existingId?: string;
  [extra: string]: unknown;
}

/** RFC 7807 problem details for request-level errors (RFC 8620 §3.6.1). */
export interface RequestProblem {
  type: string;
  status: number;
  detail: string;
  limit?: string;
}

const URN = "urn:ietf:params:jmap:error:";

export const problem = {
  limit: (limit: string, detail: string): RequestProblem => ({
    detail,
    limit,
    status: 400,
    type: `${URN}limit`,
  }),
  notJSON: (detail: string): RequestProblem => ({
    detail,
    status: 400,
    type: `${URN}notJSON`,
  }),
  notRequest: (detail: string): RequestProblem => ({
    detail,
    status: 400,
    type: `${URN}notRequest`,
  }),
  unknownCapability: (detail: string): RequestProblem => ({
    detail,
    status: 400,
    type: `${URN}unknownCapability`,
  }),
};

export const jmapError = (
  type: JmapErrorType,
  description?: string,
  extra: Record<string, unknown> = {}
): JmapError =>
  description === undefined
    ? { type, ...extra }
    : { description, type, ...extra };

/** The fields a tagged protocol error from @cubby/result can carry. */
export interface TaggedLike {
  readonly _tag: JmapErrorType;
  readonly description?: string;
  readonly properties?: string[];
  readonly existingId?: string;
}

/** Renders a tagged error from the store as a wire error, keeping its description, properties and existingId. */
export const fromTagged = (error: TaggedLike): JmapError => {
  const out: JmapError = { type: error._tag };
  if (error.description !== undefined) {
    out.description = error.description;
  }
  if (error.properties !== undefined) {
    out.properties = [...error.properties];
  }
  if (error.existingId !== undefined) {
    out.existingId = error.existingId;
  }
  return out;
};
